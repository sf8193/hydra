/** Whether an out-of-usage error still holds at `now`: with no reset time, until the next turn. */
export const stillOut = ({ resetsAt }: { resetsAt?: string }, now: number): boolean => !resetsAt || Date.parse(resetsAt) > now
