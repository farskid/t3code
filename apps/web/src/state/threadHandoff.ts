import {
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { createThreadHandoffEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentThreadShells } from "./threads";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(
  connectionAtomRuntime,
  environmentThreadShells.quietThreadShellAtom,
);

/** Whether `environmentId` offers links and this client may move its threads over one. */
export const canMoveThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      offersLinkedEnvironments(
        get(environmentPresentations.serverConfigsAtom).get(environmentId),
      ) && get(threadHandoffEnvironment.start.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`thread-handoff:available:${environmentId}`)),
);

export function readCanMoveThreads(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canMoveThreadsAtom(environmentId));
}

export interface HandoffTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

const namesQuery = (environmentId: EnvironmentId) =>
  peerLinkEnvironment.names({ environmentId, input: {} });

/**
 * The machines each environment's threads can go to, by name, once loaded. A menu opens without
 * waiting, so the sidebar mounts this. Reading names asks no linked machine.
 */
export const handoffTargetsAtom = Atom.make((get) => {
  const environments = get(environmentSummaries.identitiesAtom);
  const targets = new Map<EnvironmentId, ReadonlyArray<HandoffTarget>>();
  for (const environmentId of get(environmentPresentations.serverConfigsAtom).keys()) {
    if (!get(canMoveThreadsAtom(environmentId))) continue;
    const links = AsyncResult.getOrElse(get(namesQuery(environmentId)), () => null)?.links ?? [];
    targets.set(
      environmentId,
      [...linkedEnvironmentNames({ links, environments })].map(([id, label]) => ({
        environmentId: id,
        label,
      })),
    );
  }
  return targets;
}).pipe(Atom.withLabel("thread-handoff:targets"));

/** The machines a thread menu names. Links made elsewhere are not pushed, so the next menu gets them. */
export function readHandoffTargets(environmentId: EnvironmentId): ReadonlyArray<HandoffTarget> {
  const targets = appAtomRegistry.get(handoffTargetsAtom).get(environmentId) ?? [];
  appAtomRegistry.refresh(namesQuery(environmentId));
  return targets;
}

export const threadHandoffDialog = createThreadDialog("thread-handoff:dialog-thread");
export const openThreadHandoffDialog = threadHandoffDialog.open;

/** Failed moves this client closed, hidden until the environment clears them. */
export const dismissedThreadHandoffsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-handoff:dismissed"),
);
