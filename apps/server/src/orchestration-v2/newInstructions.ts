import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";

/**
 * Whether a user message asks the thread for something new, which keeps it here when a move waits.
 * Wakes the server sends, such as a subagent's report, and answers to the agent's own questions
 * belong to the work the move waits for.
 */
export const bringsNewInstructions = (
  message: Pick<OrchestrationV2ConversationMessage, "id" | "notification" | "delegatedCompletion">,
): boolean =>
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  !message.id.startsWith("async-answer:");
