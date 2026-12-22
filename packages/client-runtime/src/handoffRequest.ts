import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  AuthMcpClientAccess,
  EnvironmentId,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2TurnItem,
  PeerLinkCreateInput,
  PeerLinkName,
} from "@t3tools/contracts";
import * as Result from "effect/Result";

import { linkBatchFailureLabel, linkWithMintedCode } from "./linkBatch.ts";
import type { LinkableMachine } from "./linkRequest.ts";
import { type AtomCommandResult, squashAtomCommandFailure } from "./state/runtime.ts";

export type HandoffRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "handoff_request" }
>;

export type HandoffRequestDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: only the thread that asked can move. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | { readonly kind: "answered"; readonly accepted: boolean; readonly label: string };

export function handoffRequestDisplay(
  item: Pick<HandoffRequestItem, "handoffStatus" | "acceptedLabel">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mSource,
): HandoffRequestDisplay {
  switch (item.handoffStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "accepted":
      return {
        kind: "answered",
        accepted: true,
        label:
          item.acceptedLabel === undefined
            ? resolve(msg("Accepted"))
            : resolve(msg`Accepted for ${{ machine: item.acceptedLabel }}`),
      };
    case "declined":
      return { kind: "answered", accepted: false, label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", accepted: false, label: resolve(msg("Closed")) };
  }
}

/** Where a thread is headed while its move waits or runs, or null. */
export const threadMovingLabel = (
  handoff: OrchestrationV2ThreadHandoff | null | undefined,
  resolve: M = mSource,
): string | null =>
  handoff?.state === "pending"
    ? resolve(msg`Moves to ${{ machine: handoff.label }} when done`)
    : handoff?.state === "departing"
      ? resolve(msg`Moving to ${{ machine: handoff.label }}…`)
      : null;

/** What a link made from the move card lets agents here do there, until the user picks. */
export const HANDOFF_LINK_DEFAULT_ACCESS: AuthMcpClientAccess = "approval-required";

/** A machine the move picker lists. */
export interface HandoffMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Set when the thread's machine has no link to it yet, so the move links them first. */
  readonly toLink: LinkableMachine | null;
}

/**
 * The machines a thread can go to: the ones its machine links to, then those this client can link
 * it to. Empty until `links` is known, since linking a linked machine again replaces its token.
 */
export function handoffMachines(
  links: ReadonlyArray<PeerLinkName> | undefined,
  known: ReadonlyArray<LinkableMachine>,
  mayLink: (environmentId: EnvironmentId) => boolean,
): ReadonlyArray<HandoffMachine> {
  if (links === undefined) return [];
  const linked = new Set(links.map((link) => link.environmentId));
  return [
    ...links.map(({ environmentId, label }) => ({
      environmentId,
      label: known.find((machine) => machine.environmentId === environmentId)?.label ?? label,
      toLink: null,
    })),
    ...known.flatMap((machine) =>
      !linked.has(machine.environmentId) &&
      machine.connected &&
      machine.urls.length > 0 &&
      mayLink(machine.environmentId)
        ? [{ environmentId: machine.environmentId, label: machine.label, toLink: machine }]
        : [],
    ),
  ];
}

/** The machine picked or suggested. With neither, the only linked one, else the only one. */
export function handoffMachine(
  machines: ReadonlyArray<HandoffMachine>,
  wanted: EnvironmentId | null | undefined,
): HandoffMachine | undefined {
  if (wanted != null) return machines.find((machine) => machine.environmentId === wanted);
  const linked = machines.filter((machine) => machine.toLink === null);
  const choices = linked.length > 0 ? linked : machines;
  return choices.length === 1 ? choices[0] : undefined;
}

/** Links the thread's machine to `machine` ahead of its move. Null once linked, else why not. */
export async function linkForHandoff(
  input: Pick<Parameters<typeof linkWithMintedCode>[0], "machine" | "access" | "mint"> & {
    readonly link: (create: PeerLinkCreateInput) => Promise<AtomCommandResult<unknown, unknown>>;
  },
  resolve: M = mSource,
): Promise<string | null> {
  const outcome = await linkWithMintedCode({
    ...input,
    link: async (create) => {
      const result = await input.link(create);
      return result._tag === "Success"
        ? Result.succeed(result.value)
        : Result.fail(squashAtomCommandFailure(result));
    },
  });
  return outcome.kind === "linked"
    ? null
    : (outcome.detail ?? linkBatchFailureLabel(outcome.failure, resolve));
}
