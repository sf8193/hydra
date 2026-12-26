// What the server and the page both ask of a PR to merge.

import type { PrFacts } from './web-api.js'

export const PR = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#]|$)/

export const anyFailed = (pr: PrFacts): boolean => pr.failed || pr.checks.some(c => c.state === 'failed')
