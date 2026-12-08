/**
 * Runs the in-place native compile inside the builder image for `container-build.docker.spec.ts`:
 * `in-place-compile.ts <exported tree> <epoch> <platform>`.
 */
import { readRecipe } from '../../../src/closure/config.ts'
import { compileNativeInPlace } from '../../../src/closure/native-build.ts'
import type { RuntimePlatform } from '@delorun/contract-release-manifest'

const [source, epoch, platform] = process.argv.slice(2)
await compileNativeInPlace({ toolchain: readRecipe().toolchain, source: source!, platforms: [platform as RuntimePlatform], epoch: Number(epoch) })
