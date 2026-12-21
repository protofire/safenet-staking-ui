import type { AcceptedActionStatus, BuildActionCallsContext } from '@spicenet-io/spiceflow-ui'
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  stringToHex,
  type Address,
  type Hash,
  type TransactionReceipt,
} from 'viem'

import { stakingAbi } from '@/abi/stakingAbi'

// The funding route is only available for the verified Ethereum deployment.
export const safeToken: Address = '0x5aFE3855358E112B5647B952709E6165e1c1eEEe'
export const staking: Address = '0x115E78f160e1E3eF163B05C84562Fa16fA338509'

export type StakeReview = {
  owner: Address
  validator: Address
  position: bigint
  delay: bigint
  commission: number | null
}

export type StakeOrder = StakeReview & { amount: bigint; shortfall: bigint }

export function stakeKey(order: StakeOrder) {
  const { owner, validator, position, amount, shortfall, delay, commission } = order
  return (
    'safenet-' +
    keccak256(
      stringToHex(
        [1, staking, safeToken, owner, validator, position, amount, shortfall, delay, commission]
          .join(':')
          .toLowerCase(),
      ),
    )
  )
}

function calls({ validator, amount }: StakeOrder) {
  return [
    {
      to: safeToken,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [staking, amount] }),
    },
    {
      to: staking,
      value: 0n,
      data: encodeFunctionData({
        abi: stakingAbi,
        functionName: 'stake',
        args: [validator, amount],
      }),
    },
  ]
}

export function stakeCalls(order: StakeOrder, delivered: bigint, ctx: BuildActionCallsContext) {
  if (
    delivered <= 0n ||
    delivered !== order.shortfall ||
    delivered > order.amount ||
    ctx.chainId !== 1 ||
    !isAddressEqual(ctx.destinationToken, safeToken) ||
    !ctx.executorAddress ||
    !isAddressEqual(ctx.executorAddress, order.owner) ||
    !ctx.beneficiary ||
    !isAddressEqual(ctx.beneficiary, order.owner) ||
    !isAddressEqual(ctx.userAddress, order.owner)
  ) {
    throw Error('The route must deliver the exact SAFE shortfall to your connected wallet.')
  }
  return calls(order)
}

type Execution = NonNullable<AcceptedActionStatus['externalExecution']>

// Recover from the accepted backend action, never the edited amount or post-delivery balance.
export function recoverStake(review: StakeReview, execution: Execution): StakeOrder {
  const invalid = Error('Check the original stake, validator and wallet before continuing.')
  const stake = execution.calls[1]
  if (
    !stake ||
    execution.calls.length !== 2 ||
    execution.chainId !== 1 ||
    execution.executor.toLowerCase() !== review.owner.toLowerCase() ||
    execution.inputToken.toLowerCase() !== safeToken.toLowerCase() ||
    execution.executionMode === 'wallet-envelope'
  )
    throw invalid
  const decoded = decodeFunctionData({ abi: stakingAbi, data: stake.data as Hash })
  if (decoded.functionName !== 'stake') throw invalid
  const order = { ...review, amount: decoded.args[1], shortfall: BigInt(execution.inputAmount) }
  if (
    order.shortfall <= 0n ||
    order.shortfall > order.amount ||
    execution.recoveryKey !== stakeKey(order) ||
    !calls(order).every((expected, i) => {
      const call = execution.calls[i]
      return (
        call &&
        expected.to.toLowerCase() === call.to.toLowerCase() &&
        call.data.toLowerCase() === expected.data &&
        BigInt(call.value) === 0n
      )
    })
  )
    throw invalid
  return order
}

export function verifyTransfer(
  receipt: TransactionReceipt,
  hash: Hash,
  from: Address,
  to: Address,
  amount: bigint,
) {
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs,
  }).filter(
    (log) =>
      isAddressEqual(log.address, safeToken) &&
      isAddressEqual(log.args.from, from) &&
      isAddressEqual(log.args.to, to),
  )
  if (
    receipt.status !== 'success' ||
    receipt.transactionHash !== hash ||
    transfers.reduce((sum, log) => sum + log.args.value, 0n) !== amount
  ) {
    throw Error('Could not verify the SAFE transfer. Check the original transaction.')
  }
}

export function verifyStake(
  order: StakeOrder,
  hash: Hash,
  receipt: TransactionReceipt,
  position: bigint,
) {
  verifyTransfer(receipt, hash, order.owner, staking, order.amount)
  const events = parseEventLogs({
    abi: stakingAbi,
    eventName: 'StakeIncreased',
    logs: receipt.logs,
  }).filter((log) => isAddressEqual(log.address, staking))
  const event = events[0]?.args
  if (
    !receipt.to ||
    !isAddressEqual(receipt.to, staking) ||
    !isAddressEqual(receipt.from, order.owner) ||
    events.length !== 1 ||
    !event ||
    !isAddressEqual(event.staker, order.owner) ||
    !isAddressEqual(event.validator, order.validator) ||
    event.amount !== order.amount ||
    position !== order.position + order.amount
  ) {
    throw Error(
      'Could not confirm the increase in your stake. Check your portfolio before retrying.',
    )
  }
}

// EIP-7702 delegation designators still identify externally owned accounts.
export function isEoaCode(code: string | undefined | null) {
  return !code || code === '0x' || /^0xef0100[0-9a-f]{40}$/i.test(code)
}

// Cancelled funding can leave an unsubmitted external plan in wallet history.
// A changed balance alone cannot release an uncertain action.
export async function pendingStake(
  actions: AcceptedActionStatus[],
  owner: Address,
  embedded: Address,
  recoveryStatus: (id: string) => Promise<string>,
) {
  for (const action of actions) {
    const plan = action.externalExecution
    if (
      !plan?.recoveryKey.startsWith('safenet-') ||
      plan.status === 'complete' ||
      plan.executor.toLowerCase() !== owner.toLowerCase() ||
      action.user.toLowerCase() !== embedded.toLowerCase()
    )
      continue
    if (
      action.status === 'error' &&
      action.intents.length === 1 &&
      plan.status === 'awaiting-wallet' &&
      plan.calls.every((c) => c.status === 'unsubmitted') &&
      (await recoveryStatus(action.actionId)) === 'cancelled'
    )
      continue
    return action
  }
  return null
}
