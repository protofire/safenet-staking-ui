import type { AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import {
  decodeFunctionData,
  encodeEventTopics,
  encodeAbiParameters,
  erc20Abi,
  type TransactionReceipt,
  type Hash,
} from 'viem'
import { describe, it, expect } from 'vitest'

import {
  isEoaCode,
  pendingStake,
  stakeKey,
  stakeCalls,
  staking,
  safeToken,
  recoverStake,
  verifyStake,
  verifyTransfer,
} from './stakeFunding'
import { stakingAbi } from '@/abi/stakingAbi'
import { SAFE, TEST_ACCOUNT as owner, TEST_VALIDATOR as validator } from '@/test/fixtures'

const order = {
  owner,
  validator,
  amount: 3n * SAFE,
  shortfall: SAFE,
  position: 8n * SAFE,
  delay: 172800n,
  commission: 0.05,
}
const ctx = {
  chainId: 1,
  destinationToken: safeToken,
  userAddress: owner,
  executorAddress: owner,
  beneficiary: owner,
}
const calls = stakeCalls(order, SAFE, ctx)
const execution: NonNullable<AcceptedActionStatus['externalExecution']> = {
  recoveryKey: stakeKey(order),
  executor: owner,
  inputAmount: SAFE.toString(),
  inputToken: safeToken,
  chainId: 1,
  status: 'awaiting-wallet',
  calls: calls.map((call) => ({
    ...call,
    value: '0',
    status: 'unsubmitted',
    nonce: null,
    startBlock: null,
    transactionHash: null,
  })),
}
const hash: Hash = ('0x' + '11'.repeat(32)) as Hash
const data = encodeAbiParameters([{ type: 'uint256' }], [order.amount])
const receipt = {
  transactionHash: hash,
  status: 'success',
  from: owner,
  to: staking,
  logs: [
    {
      address: safeToken,
      data,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: owner, to: staking },
      }),
    },
    {
      address: staking,
      data,
      topics: encodeEventTopics({
        abi: stakingAbi,
        eventName: 'StakeIncreased',
        args: { staker: owner, validator },
      }),
    },
  ],
} as TransactionReceipt

describe('SAFE shortfall funding', () => {
  it('excludes contracts while retaining delegated EOAs', () => {
    expect(isEoaCode(undefined)).toBe(true)
    expect(isEoaCode('0xef0100' + validator.slice(2))).toBe(true)
    expect(isEoaCode('0xef010012')).toBe(false)
    expect(isEoaCode('0x610000')).toBe(false)
  })
  it('routes only the shortfall and approves and stakes the entire reviewed amount', () => {
    expect(calls.map((c) => [c.to, c.value])).toEqual([
      [safeToken, 0n],
      [staking, 0n],
    ])
    expect(decodeFunctionData({ abi: erc20Abi, data: calls[0]!.data })).toEqual({
      functionName: 'approve',
      args: [staking, order.amount],
    })
    expect(decodeFunctionData({ abi: stakingAbi, data: calls[1]!.data })).toEqual({
      functionName: 'stake',
      args: [validator, order.amount],
    })
    expect(stakeCalls({ ...order, shortfall: 1n }, 1n, ctx)).toEqual(calls)
  })
  it('rejects a wrong amount, chain, receiver, token or executor', () => {
    for (const delivered of [0n, SAFE - 1n, SAFE + 1n, order.amount])
      expect(() => stakeCalls(order, delivered, ctx)).toThrow()
    for (const patch of [
      { chainId: 8453 },
      { executorAddress: validator },
      { beneficiary: validator },
      { userAddress: staking },
      { destinationToken: staking },
    ])
      expect(() => stakeCalls(order, SAFE, { ...ctx, ...patch })).toThrow()
  })
  it('reconstructs the accepted stake across reload and rejects changed conditions and calls', () => {
    const { owner, validator, position, delay, commission } = order
    const review = { owner, validator, position, delay, commission }
    expect(recoverStake(review, execution)).toEqual(order)
    for (const patch of [
      { validator: owner },
      { owner: validator },
      { position: 0n },
      { commission: null },
      { delay: 10n },
    ])
      expect(() => recoverStake({ ...review, ...patch }, execution)).toThrow()
    for (const patch of [
      { inputToken: owner },
      { inputAmount: '0' },
      { chainId: 56 },
      { executor: validator },
      { recoveryKey: 'different' },
      { calls: execution.calls.slice(1) },
      { calls: execution.calls.map((c) => ({ ...c, to: owner })) },
      { calls: execution.calls.map((c) => ({ ...c, value: '1' })) },
      { calls: execution.calls.map((c) => ({ ...c, data: c.data + '01' })) },
    ])
      expect(() => recoverStake(review, { ...execution, ...patch })).toThrow()
  })
  it('verifies the exact delivery before resuming', () => {
    expect(() => verifyTransfer(receipt, hash, owner, staking, order.amount)).not.toThrow()
    expect(() => verifyTransfer(receipt, hash, owner, validator, order.amount)).toThrow()
    expect(() => verifyTransfer(receipt, hash, owner, staking, order.amount - 1n)).toThrow()
  })
  it('requires a successful receipt, matching transfer and stake event, and exact position increase', () => {
    const position = order.position + order.amount
    expect(() => verifyStake(order, hash, receipt, position)).not.toThrow()
    expect(() => verifyStake(order, hash, receipt, position - 1n)).toThrow()
    expect(() => verifyStake({ ...order, validator: owner }, hash, receipt, position)).toThrow()
    for (const patch of [
      { status: 'reverted' as const },
      { from: validator },
      { to: validator },
      { logs: receipt.logs.slice(0, 1) },
      { logs: receipt.logs.slice(1) },
      { logs: receipt.logs.concat(receipt.logs) },
      { logs: receipt.logs.map((l) => ({ ...l, address: validator })) },
    ])
      expect(() => verifyStake(order, hash, { ...receipt, ...patch }, position)).toThrow()
  })
})

it('only clears a cancelled source with no attempted external calls', async () => {
  const event = {
    externalExecution: execution,
    status: 'error',
    user: validator,
    actionId: 'test',
    autoContinue: true,
    createdAt: '',
    intents: [{ intentId: 'test/0', status: 'error', steps: [] }],
  }
  expect(await pendingStake([event], owner, validator, async () => 'cancelled')).toBeNull()
  expect(await pendingStake([event], owner, validator, async () => 'unresolved')).toBe(event)
  const attempted = {
    ...event,
    externalExecution: {
      ...execution,
      calls: execution.calls.map((c) => ({ ...c, status: 'prepared' as const })),
    },
  }
  expect(await pendingStake([event, attempted], owner, validator, async () => 'cancelled')).toBe(
    attempted,
  )
})
