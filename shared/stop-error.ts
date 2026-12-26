/** Whether an out-of-usage error still holds at `now`: with no reset time, until the next turn. */
export const stillOut = ({ resetsAt }: { resetsAt?: string }, now: number): boolean => !resetsAt || Date.parse(resetsAt) > now

/** An engine's error as the chat quotes it: its first line, cut short. */
export const errorWords = (text: string): string => {
  const line = text.trim().split('\n')[0]!
  return line.length > 160 ? `${line.slice(0, 159)}…` : line
}
