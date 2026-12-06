import {createFakeBackend, createMoneyer} from '@forgesworn/moneyer'
import {createFakeBackend as createCurrentFakeBackend, createMoneyer as createCurrentMoneyer} from 'moneyer-current'

export type MoneyerRelease = {
  version: string
  postSwap: boolean
  createFakeBackend: typeof createFakeBackend | typeof createCurrentFakeBackend
  createMoneyer: typeof createMoneyer | typeof createCurrentMoneyer
}

export type TestMoneyer = Awaited<ReturnType<MoneyerRelease['createMoneyer']>>

// Both releases are pinned in package.json and exercised with fake Lightning.
export const legacyMoneyer: MoneyerRelease = {
  version: '0.22.0',
  postSwap: false,
  createFakeBackend,
  createMoneyer
}

export const currentMoneyer: MoneyerRelease = {
  version: '0.24.0',
  postSwap: true,
  createFakeBackend: createCurrentFakeBackend,
  createMoneyer: createCurrentMoneyer
}

export const moneyerReleases = [legacyMoneyer, currentMoneyer]
