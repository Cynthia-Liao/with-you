import type { PendingActionWorkflow } from "./workflow";

type NotifyChannel = (channelId: string, message: string) => Promise<void>;
const expirationMessage = "這次行事曆操作已逾時。需要的話，可以重新提出需求。";

export async function processPendingExpiration(
  workflow: Pick<PendingActionWorkflow, "expireDue">,
  notify: NotifyChannel,
): Promise<void> {
  for (const action of workflow.expireDue()) {
    try {
      await notify(action.channelId, expirationMessage);
    } catch {
      console.error("Pending Action expiration notification failed.");
    }
  }
}

export function startPendingExpiration(
  workflow: Pick<PendingActionWorkflow, "expireDue">,
  notify: NotifyChannel,
): () => void {
  let processing = false;
  async function sweep(): Promise<void> {
    if (processing) {
      return;
    }
    processing = true;
    try {
      await processPendingExpiration(workflow, notify);
    } catch {
      console.error("Pending Action expiration sweep failed.");
    } finally {
      processing = false;
    }
  }
  const timer = setInterval(() => void sweep(), 1_000);
  timer.unref();
  void sweep();
  return () => clearInterval(timer);
}
