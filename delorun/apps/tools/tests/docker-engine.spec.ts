/**
 * Whether the Docker engine is rootless, read from `docker info`'s security options.
 */
import { describe, expect, it } from 'vitest'
import { engineIsRootless, type EngineDocker } from '../src/docker-engine.ts'

describe('engineIsRootless', () => {
  const answering = (stdout: string, status = 0): EngineDocker => (args, inherit) => {
    expect(args).toEqual(['info', '--format', '{{json .SecurityOptions}}'])
    expect(inherit).toBe(false)
    return { status, stdout, stderr: status === 0 ? '' : 'Cannot connect to the Docker daemon\n' }
  }

  it('reads rootless from the engine\'s security options', () => {
    expect(engineIsRootless(answering('["name=apparmor,profile=default","name=rootless"]'))).toBe(true)
    expect(engineIsRootless(answering('["name=apparmor,profile=default","name=seccomp,profile=builtin","name=cgroupns"]'))).toBe(false)
    expect(engineIsRootless(answering('null'))).toBe(false)
  })

  it('throws when the engine does not answer', () => {
    expect(() => engineIsRootless(answering('', 1))).toThrow('docker info failed with 1: Cannot connect to the Docker daemon')
  })
})
