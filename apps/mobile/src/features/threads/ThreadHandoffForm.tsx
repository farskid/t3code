import { useAtomValue } from "@effect/atom-react";
import {
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffMachine,
  handoffMachines,
  type HandoffRequestItem,
  linkForHandoff,
} from "@t3tools/client-runtime/handoff-request";
import { threadMoveWaits } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadHasQueuedMessages, useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { SettingsSection } from "../settings/components/SettingsSection";
import { LINK_ACCESS_CHOICES } from "./LinkRequestCard";
import { useHandoffProject } from "./useHandoffProject";

/** Picks the machine a thread moves to, linking it first when needed, and starts the move. */
export function ThreadHandoffForm(props: {
  readonly threadRef: ScopedThreadRef;
  /** The agent's ask this answers. */
  readonly request?: HandoffRequestItem;
  /** Set by a sheet, which closes as the move starts: the thread's own notice shows the rest. */
  readonly sheet?: { readonly isOpen: () => boolean; readonly close: () => void };
}) {
  const { request, sheet } = props;
  const { environmentId, threadId } = props.threadRef;
  const threadKey = scopedThreadKey(environmentId, threadId);
  const gt = useGT();
  const m = useMessages();
  const shell = useQuietThreadShell(props.threadRef);
  const canMove = useCanMoveThreads(environmentId);
  // Linking is changed on this thread's machine too, which this session may not be allowed to.
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the logs.
    reportFailure: false,
    reportDefect: false,
  });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(threadKey);

  const linked = useEnvironmentQuery(threadHandoffEnvironment.linked({ environmentId, input: {} }));
  const machines = handoffMachines(
    linked.data?.links,
    useLinkableMachines(environmentId, true, false),
    () => mayLinkHere,
  );
  const failedOn = shell?.handoff?.state === "failed" ? shell.handoff.environmentId : undefined;
  const chosen = handoffMachine(machines, picked ?? request?.environmentId ?? failedOn);
  // This device creates the link's code there, which its session must be allowed to.
  const mayMint = useEnvironmentScope(chosen?.environmentId ?? null, AuthAccessWriteScope);
  const checked = useEnvironmentQuery(
    chosen === undefined
      ? null
      : threadHandoffEnvironment.options({
          environmentId,
          input: { threadId, environmentId: chosen.environmentId },
        }),
  );
  const option = checked.data?.options.find(
    (candidate) => candidate.environmentId === chosen?.environmentId,
  );
  const suggestedProject =
    chosen !== undefined && chosen.environmentId === request?.environmentId
      ? request.projectId
      : undefined;
  const needsProject =
    checked.data !== null &&
    suggestedProject === undefined &&
    (chosen?.toLink ? checked.data.scratch !== true : option?.projectSelectionRequired === true);
  const project = useHandoffProject(
    props.threadRef,
    chosen?.environmentId,
    needsProject,
    busy || !canMove,
    option?.projectChoices,
    request?.id,
  );
  const ready =
    chosen !== undefined &&
    checked.data !== null &&
    (chosen.toLink !== null ? mayMint : option !== undefined) &&
    (needsProject
      ? project.projectId !== undefined || project.clone !== undefined
      : suggestedProject !== undefined || (option?.reason ?? null) === null);

  const move = async () => {
    if (chosen === undefined || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const stop = (message: string | null) => {
      inFlight.current = false;
      setBusy(false);
      setError(message);
    };
    if (chosen.toLink !== null) {
      const failure = await linkForHandoff(
        {
          machine: chosen.toLink,
          access,
          mint: mintPairingCodeOn,
          link: (input) => link({ environmentId, input }),
        },
        m,
      );
      if (failure !== null) {
        stop(failure);
        return;
      }
      // Linking took a while: the sheet may be closed, and a message queued here meanwhile would
      // be stranded by the move.
      if ((sheet && !sheet.isOpen()) || threadHasQueuedMessages(threadKey)) {
        stop(null);
        return;
      }
    }
    if (project.clone) {
      stop(null);
      project.clone();
      return;
    }
    sheet?.close();
    const result = await start({
      environmentId,
      input: {
        threadId,
        environmentId: chosen.environmentId,
        projectId: project.projectId ?? suggestedProject ?? option?.projectId ?? undefined,
        turnItemId: request?.id,
      },
    });
    stop(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    const message = failure instanceof Error ? failure.message : gt`The thread could not be moved.`;
    if (sheet) Dialog.alert(gt`Could not move to ${{ machine: chosen.label }}`, message);
    else setError(message);
  };

  const queryError = linked.data === null ? linked.error : checked.error;
  const note = outboxWaiting
    ? gt`A message is still waiting to send from this device. Send or discard it first.`
    : linked.data === null
      ? linked.error === null
        ? gt`Loading machines…`
        : null
      : machines.length === 0
        ? gt`This machine has no linked machines. Link one in Settings on desktop or web.`
        : chosen === undefined
          ? null
          : chosen.toLink !== null && !mayMint
            ? gt`This device may not create a link on ${{ machine: chosen.label }}. Link it from Settings on a device that can.`
            : checked.data === null
              ? checked.error === null
                ? gt`Checking ${{ machine: chosen.label }}…`
                : null
              : !ready || project.clone !== undefined
                ? (option?.reason ?? gt`No project is available on this machine.`)
                : request === undefined && shell !== null && threadMoveWaits(shell)
                  ? gt`The thread is working. It moves once that work finishes.`
                  : null;

  return (
    <>
      {machines.length > 0 ? (
        <SettingsSection title={gt`Machine`}>
          {machines.map((machine, index) => (
            <ListChoiceRow
              key={machine.environmentId}
              label={machine.label}
              {...(machine.toLink === null ? {} : { description: gt`Not linked yet` })}
              selected={chosen?.environmentId === machine.environmentId}
              separated={index > 0}
              disabled={busy || !canMove}
              onPress={() => {
                setPicked(machine.environmentId);
                setError(null);
              }}
            />
          ))}
        </SettingsSection>
      ) : null}
      {chosen?.toLink && mayMint ? (
        <SettingsSection title={gt`What agents here may do there`}>
          {/* A thread cannot be moved over a read-only link. */}
          {LINK_ACCESS_CHOICES.filter((choice) => choice.access !== "read-only").map(
            (choice, index) => (
              <ListChoiceRow
                key={choice.access}
                label={m(choice.label)}
                description={m(choice.description)}
                selected={choice.access === access}
                separated={index > 0}
                disabled={busy}
                onPress={() => setAccess(choice.access)}
              />
            ),
          )}
        </SettingsSection>
      ) : null}
      {project.picker}
      {note === null ? null : (
        <Text className="font-sans text-xs text-foreground-muted">{note}</Text>
      )}
      {(error ?? queryError) !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error ?? queryError}
        </Text>
      ) : !canMove ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Only someone who can run agents on this machine can move it or decline.</T>
        </Text>
      ) : null}
      <Button
        label={
          project.clone
            ? gt`Add project and move`
            : chosen?.toLink
              ? gt`Link and move`
              : chosen === undefined
                ? gt`Move`
                : gt`Move to ${{ machine: chosen.label }}`
        }
        tone="primary"
        fullWidth
        loading={busy}
        disabled={busy || outboxWaiting || !canMove || !ready}
        onPress={() => void move()}
      />
    </>
  );
}
