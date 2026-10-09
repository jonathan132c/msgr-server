import { describe, expect, it } from 'vitest'
import { parseYaml, readRepoFile, yamlAt } from '../testing/deploy-artifacts.js'
import type { YamlNode } from '../testing/deploy-artifacts.js'

// MSGR-1.9 AC5: the CI workflow, parsed. A high-severity advisory in a
// production dependency must turn the workflow red.
const WORKFLOW = '.github/workflows/claude-quality-gate.yml'
const workflow = parseYaml(readRepoFile(WORKFLOW))
const jobs = yamlAt(workflow, 'jobs')?.children ?? []

function steps(job: YamlNode): YamlNode[] {
  return yamlAt(job.children, 'steps')?.children ?? []
}

function runOf(step: YamlNode): string {
  return yamlAt(step.children, 'run')?.value ?? ''
}

function stepsRunning(pattern: RegExp): { job: YamlNode, step: YamlNode }[] {
  return jobs.flatMap((job) => steps(job).filter((step) => pattern.test(runOf(step))).map((step) => ({ job, step })))
}

describe(WORKFLOW, () => {
  it('runs npm audit --omit=dev --audit-level=high with no continue-on-error (MSGR-1.9 AC5)', () => {
    const audits = stepsRunning(/(^|\s)npm audit --omit=dev --audit-level=high(\s|$)/)
    expect(audits).toHaveLength(1)
    for (const { job, step } of audits) {
      expect(yamlAt(step.children, 'continue-on-error')).toBeUndefined()
      expect(yamlAt(job.children, 'continue-on-error')).toBeUndefined()
      // `|| true` (or a trailing `; true`) would swallow the failure just the same.
      expect(runOf(step)).not.toMatch(/\|\||;\s*true\b|--dry-run/)
    }
  })

  it('builds the production image', () => {
    expect(stepsRunning(/(^|\s)docker build\b/)).toHaveLength(1)
  })

  it('greps deploy/compose.yml for literal secrets', () => {
    const greps = stepsRunning(/scripts\/ci\/compose-no-literal-secrets\.sh deploy\/compose\.yml/)
    expect(greps).toHaveLength(1)
    expect(yamlAt(greps[0]?.step.children ?? [], 'continue-on-error')).toBeUndefined()
  })
})
