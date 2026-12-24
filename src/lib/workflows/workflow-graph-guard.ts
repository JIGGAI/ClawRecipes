import { ticketDispatchPolicy } from './ticket-dispatch';
import { withWorkflowBoardTransaction } from './workflow-board-transaction';

/** Check mode under the physical board flock and hold it through all mutations. */
export function withGraphWorkflowAdmission<T>(root: string, fn: () => Promise<T>): Promise<T> {
  return withWorkflowBoardTransaction(root, async () => {
    if (await ticketDispatchPolicy(root)) throw new Error('Role-pull ticket dispatch: graph execution and admission are disabled for this team');
    return fn();
  });
}
