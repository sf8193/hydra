// Single-owner re-export of the pure legibility-gate rules for daemon tiers (T0).
// The canonical file lives inside `mod/hooks/legibility.ts` (no imports from outside `mod/`, zero I/O, zero clock reads)
// because `claude plugin validate mod` refuses symlinks or imports that escape the `mod/` plugin root.
export * from '../mod/hooks/legibility.ts'
