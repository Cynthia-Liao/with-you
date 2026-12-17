import { ResponseGenerator } from "../llm/response-generator";
import type { PendingActionWorkflow } from "./workflow";

type NotifyChannel = (channelId: string, message: string) => Promise<void>;
const defaultGenerator = new ResponseGenerator();

export async function processPendingExpiration(
  workflow: Pick<PendingActionWorkflow, "expireDue">,
  notify: NotifyChannel,
  generator: Pick<ResponseGenerator, "generate"> = defaultGenerator,
): Promise<void> {
  for (const action of workflow.expireDue()) {
    try {
      await notify(action.channelId, await generator.generate({ type: "pending_expired" }, { userId: action.userId }));
    } catch {
      console.error("Pending Action expiration notification failed.");
    }
  }
}

export function startPendingExpiration(
  workflow: Pick<PendingActionWorkflow, "expireDue">,
  notify: NotifyChannel,
  generator?: Pick<ResponseGenerator, "generate">,
): () => Promise<void> {
  let running: Promise<void> | undefined;
  function sweep(): void {
    running ??= processPendingExpiration(workflow, notify, generator)
      .catch(() => console.error("Pending Action expiration sweep failed."))
      .finally(() => { running = undefined; });
  }
  const timer = setInterval(sweep, 1_000);
  timer.unref();
  sweep();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
