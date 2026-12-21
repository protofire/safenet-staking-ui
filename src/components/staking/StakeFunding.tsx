import {
  getEmbeddedConnectedWallet,
  PrivyProvider,
  useCreateWallet,
  useLoginWithSiwe,
  usePrivy,
  useWallets,
} from '@privy-io/react-auth'
import {
  assetPositionId,
  getChainName,
  relayerService,
  SpiceFlowProvider,
  useSpiceSupply,
  type AcceptedActionStatus,
  type Asset,
  type BuildActionCallsContext,
} from '@spicenet-io/spiceflow-ui'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  erc20Abi,
  formatEther,
  formatUnits,
  isAddressEqual,
  isHash,
  type Address,
  type Hash,
} from 'viem'
import { useAccount, usePublicClient, useSignMessage } from 'wagmi'

import { stakingAbi } from '@/abi/stakingAbi'
import { Button } from '@/components/ui/button'
import { env } from '@/config/env'
import { fundingApi, fundingRpcs } from '@/config/funding'
import { useValidators } from '@/hooks/useValidators'
import { isUserRejection } from '@/lib/contractErrors'
import { formatPercentFromRate, truncateStakeAddress } from '@/lib/format'
import { queryClient } from '@/lib/queryClient'
import {
  isEoaCode,
  pendingStake,
  recoverStake,
  safeToken,
  stakeCalls,
  stakeKey,
  staking,
  verifyStake,
  verifyTransfer,
  type StakeOrder,
  type StakeReview,
} from '@/lib/stakeFunding'

const rpcOverrides = { 1: env.VITE_RPC_URL, ...fundingRpcs }
const chains = Object.keys(rpcOverrides).map(Number)
const destinationToken = { chainId: 1, address: safeToken, symbol: 'SAFE', decimals: 18 }
const same = (a: string | undefined, b: Address) => a?.toLowerCase() === b.toLowerCase()
const units = (value: bigint, token: { decimals: number; symbol: string }) =>
  formatUnits(value, token.decimals) + ' ' + token.symbol

type Props = {
  review: StakeReview
  order?: StakeOrder
  onCredit: (credit: { hash: Hash; amount: bigint }) => void
  onBusy: (busy: boolean) => void
}

export default function StakeFunding(props: Props) {
  return (
    <PrivyProvider
      appId="cmltzt02300i20cl8zqgzgho8"
      config={{
        loginMethods: ['wallet'],
        embeddedWallets: { ethereum: { createOnLogin: 'all-users' } },
      }}
    >
      <FundingAccount {...props} />
    </PrivyProvider>
  )
}

function FundingAccount(props: Props) {
  const {
    review: { owner },
    order,
    onBusy,
  } = props
  const { ready, authenticated, user, logout } = usePrivy()
  const { wallets, ready: loaded } = useWallets()
  const { generateSiweMessage, loginWithSiwe } = useLoginWithSiwe()
  const { signMessageAsync } = useSignMessage()
  const { createWallet } = useCreateWallet()
  const { connector, chainId } = useAccount()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const linked = user?.linkedAccounts.some(
    (a) =>
      a.type === 'wallet' &&
      a.chainType === 'ethereum' &&
      a.connectorType !== 'embedded' &&
      same(a.address, owner),
  )
  const existing = user?.linkedAccounts.find(
    (a) => a.type === 'wallet' && a.chainType === 'ethereum' && a.connectorType === 'embedded',
  )
  const embedded = getEmbeddedConnectedWallet(wallets)

  async function connect() {
    setBusy(true)
    onBusy(true)
    setError('')
    try {
      if (authenticated && !linked) await logout()
      else if (authenticated) await createWallet()
      else {
        if (!connector || !same((await connector.getAccounts())[0], owner) || chainId !== 1)
          throw Error('Wallet changed')
        const message = await generateSiweMessage({ address: owner, chainId: 'eip155:1' })
        const signature = await signMessageAsync({ account: owner, message })
        await loginWithSiwe({ message, signature, connectorType: connector.type })
      }
    } catch (e) {
      setError(
        isUserRejection(e)
          ? 'Sign-in cancelled.'
          : 'Could not sign in with your wallet. Please try again.',
      )
    } finally {
      setBusy(false)
      onBusy(false)
    }
  }

  if (!ready || (authenticated && !loaded)) return <p role="status">Checking your wallet…</p>
  if (authenticated && linked && existing?.type === 'wallet') {
    if (
      !embedded ||
      !same(embedded.address, existing.address as Address) ||
      same(embedded.address, owner)
    )
      return <p role="status">Opening your funding wallet…</p>
    return (
      <SpiceFlowProvider
        network="mainnet"
        mode="7702"
        provider="privy"
        appName="Safenet Staking"
        apiUrl={fundingApi}
        nativeChainId={1}
        supportedChainIds={chains}
        rpcOverrides={rpcOverrides}
      >
        <FundingActivity key={embedded.address} {...props} embedded={embedded.address as Address} />
      </SpiceFlowProvider>
    )
  }
  return (
    <div className="space-y-3 text-sm">
      {order && (
        <p>
          Fund {formatEther(order.shortfall)} SAFE to stake {formatEther(order.amount)} SAFE on
          Ethereum.
        </p>
      )}
      <p>
        {authenticated && !linked
          ? 'Sign out of the previous funding account to use your connected wallet.'
          : 'Sign in with your connected wallet to use a Spice Flow funding wallet through Privy. Your connected wallet will own the stake.'}
      </p>
      {error && <p role="alert">{error}</p>}
      <Button type="button" disabled={busy || chainId !== 1} onClick={connect}>
        {busy
          ? 'Check your wallet…'
          : !authenticated
            ? 'Sign in with your wallet'
            : linked
              ? 'Create funding wallet'
              : 'Sign out of Spice Flow'}
      </Button>
    </div>
  )
}

type FundingProps = Props & { embedded: Address }

async function previousFunding(owner: Address, embedded: Address) {
  const actions = await relayerService.getWalletActions(embedded)
  return pendingStake(actions, owner, embedded, (id) =>
    relayerService.getIntentRecoveryStatus(id, 0),
  )
}

function FundingActivity(props: FundingProps) {
  const { review, embedded, order } = props
  const [started, setStarted] = useState<{ order: StakeOrder; prior?: AcceptedActionStatus }>()
  const previous = useQuery({
    queryKey: ['stakeFunding', review.owner, embedded],
    queryFn: () => previousFunding(review.owner, embedded),
    enabled: !started,
    staleTime: 0,
    gcTime: 0,
    retry: 1,
  })

  // Keep the original controller mounted through receipt verification, including on resume.
  if (!started && previous.isError)
    return <p role="alert">Could not check previous funding. Wait before paying.</p>
  if (!started && (previous.isPending || previous.isFetching))
    return <p role="status">Checking previous funding…</p>
  const prior = started ? started.prior : previous.data
  if (prior?.externalExecution) {
    let original: StakeOrder
    try {
      original = started?.order ?? recoverStake(review, prior.externalExecution)
    } catch {
      return (
        <p role="alert">
          Check your pending stake with the original validator. The current details do not match.
        </p>
      )
    }
    return (
      <Checkout
        key={prior.actionId}
        {...props}
        order={original}
        prior={prior}
        onStart={() => setStarted({ order: original, prior })}
      />
    )
  }
  if (!order)
    return <p role="status">No pending funding found. Check your portfolio for confirmed stakes.</p>
  return <Checkout {...props} order={order} onStart={() => setStarted({ order })} />
}

function Checkout({
  order,
  embedded,
  onCredit,
  onBusy,
  prior,
  onStart,
}: FundingProps & {
  order: StakeOrder
  prior?: AcceptedActionStatus
  onStart?: () => void
}) {
  const { owner, validator, amount, shortfall } = order
  const { connector, chainId } = useAccount()
  const reader = usePublicClient({ chainId: 1 })!
  const validators = useValidators()
  const [source, setSource] = useState<Asset | null>(null)
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  const submitting = useRef(false)
  const current = useRef(false)
  const key = stakeKey(order)
  const paymentAmount = formatEther(shortfall)
  const buildActionCalls = useCallback(
    (n: bigint, ctx: BuildActionCallsContext) => stakeCalls(order, n, ctx),
    [order],
  )

  useEffect(() => {
    current.current = true
    return () => {
      current.current = false
      onBusy(false)
    }
  }, [onBusy])

  const contract = { address: staking, abi: stakingAbi } as const
  const positionRead = { ...contract, functionName: 'stakes', args: [owner, validator] } as const

  async function validate(delivered: boolean) {
    const [accounts, network, code, feed, registered, token, delay, position, balance] =
      await Promise.all([
        connector?.getAccounts(),
        connector?.getChainId(),
        reader.getCode({ address: owner }),
        validators.refetch({ throwOnError: true }),
        reader.readContract({ ...contract, functionName: 'isValidator', args: [validator] }),
        reader.readContract({ ...contract, functionName: 'SAFE_TOKEN' }),
        reader.readContract({ ...contract, functionName: 'withdrawDelay' }),
        reader.readContract(positionRead),
        reader.readContract({
          abi: erc20Abi,
          address: safeToken,
          functionName: 'balanceOf',
          args: [owner],
        }),
      ])
    const entry = feed.data?.find((v) => isAddressEqual(v.address, validator))
    if (
      !current.current ||
      !same(accounts?.[0], owner) ||
      network !== 1 ||
      !isEoaCode(code) ||
      !registered ||
      !entry?.isActive ||
      entry.commission !== order.commission ||
      !isAddressEqual(token, safeToken) ||
      delay !== order.delay ||
      position !== order.position ||
      (delivered ? balance < amount : balance !== amount - shortfall)
    ) {
      throw Error('Your wallet, SAFE balance or staking details changed. Review the stake again.')
    }
  }

  async function proof(hash: string) {
    if (!isHash(hash)) throw Error('Waiting for the staking receipt.')
    const receipt = await reader.getTransactionReceipt({ hash })
    const position = await reader.readContract({
      ...positionRead,
      blockNumber: receipt.blockNumber,
    })
    verifyStake(order, hash, receipt, position)
    const accounts = await connector?.getAccounts()
    if (!current.current || !same(accounts?.[0], owner))
      throw Error('Reconnect the original wallet.')
    await queryClient.invalidateQueries({
      predicate: (q) =>
        ['readContract', 'readContracts', 'simulateContract', 'validators'].includes(
          String(q.queryKey[0]),
        ),
    })
    if (current.current) onCredit({ hash, amount })
  }

  const flow = useSpiceSupply({
    destinationToken,
    paymentAmount,
    amountDirection: 'output',
    recipient: owner,
    selectedAsset: source && { asset: source, amount: paymentAmount },
    sourceChains: chains,
    includeExternalWalletAssets: true,
    includeCrossChainEmbeddedAssets: true,
    actionExecution: { wallet: 'external', recoveryKey: key },
    maxSlippage: 0.01,
    buildActionCalls,
    async beforeSubmit(review) {
      if (
        !source ||
        !review.selectedAsset ||
        assetPositionId(review.selectedAsset.asset) !== assetPositionId(source) ||
        review.operationKey !== flow.operationKey ||
        !review.feeQuote ||
        review.feeQuote !== flow.feeQuote ||
        !same(flow.assets.externalAddress, owner) ||
        !same(flow.assets.embeddedWalletAddress, embedded)
      )
        throw Error('The quote or wallet changed. Review funding again.')
      const [recent] = await Promise.all([previousFunding(owner, embedded), validate(false)])
      if (recent) throw Error('Check the original funding before continuing.')
    },
    onSuccess: proof,
  })
  const { assets, fees, quote, status } = flow
  const { preview, sourceSpendCap, externalGasReserve: reserve } = fees
  const active =
    status.activity.actions.find(
      (a) =>
        a.externalExecution?.recoveryKey === key &&
        same(a.user, embedded) &&
        a.externalExecution.status !== 'complete',
    ) ?? prior
  const busy = status.isExecuting || status.finalizing || checking
  useEffect(() => {
    onBusy(busy)
  }, [onBusy, busy])

  async function continueStake() {
    if (submitting.current || busy) return
    submitting.current = true
    setChecking(true)
    setError('')
    try {
      if (!active) {
        if (!flow.canExecute || status.canResumeExternalAction || prior) return
        onStart?.()
        await flow.submitPay()
        return
      }
      onStart?.()
      const [execution, history] = await Promise.all([
        relayerService.getExternalExecution(active.actionId),
        relayerService.getWalletActions(embedded),
      ])
      if (stakeKey(recoverStake(order, execution)) !== key)
        throw Error('The original stake has changed.')
      const last = execution.calls[1]
      if (last?.status === 'confirmed' && last.transactionHash)
        return await proof(last.transactionHash)
      const action = history.find((a) => a.actionId === active.actionId && same(a.user, embedded))
      const step = action?.intents[0]?.steps.filter((s) => s.chainId === 1).at(-1)
      const hash = step?.transactionHash
      if (
        !action ||
        action.intents.length !== 1 ||
        action.status === 'error' ||
        step?.status !== 'success' ||
        !hash ||
        !isHash(hash) ||
        !status.canResumeExternalAction ||
        execution.status === 'failed' ||
        execution.calls.some((call) =>
          ['conflict', 'reverted', 'unverified'].includes(call.status),
        ) ||
        status.actionId !== active.actionId
      )
        throw Error(
          'Waiting for the original funding transaction. Check wallet activity before continuing.',
        )
      verifyTransfer(await reader.getTransactionReceipt({ hash }), hash, embedded, owner, shortfall)
      await validate(true)
      await flow.resumeExternalAction()
    } catch (e) {
      setError(
        isUserRejection(e)
          ? 'Request cancelled. Check your wallet activity before continuing.'
          : e instanceof Error
            ? e.message
            : 'Could not verify your stake.',
      )
    } finally {
      submitting.current = false
      setChecking(false)
    }
  }

  const available = assets.selectable.filter(
    (a) =>
      chains.includes(a.chainId) &&
      a._source === 'wallet' &&
      same(a.owner, a.location === 'external' ? owner : embedded) &&
      !a.balanceStatus &&
      !a.balanceError &&
      a.balance > 0n &&
      !(a.chainId === 1 && same(a.address, safeToken)),
  )
  const problem =
    error ||
    status.error ||
    status.recoveryError ||
    (active?.externalExecution?.status === 'failed'
      ? 'Check your previous transactions before continuing.'
      : null)
  const pending =
    active ||
    status.pending ||
    status.canResumeExternalAction ||
    status.submissionStatus === 'unknown' ||
    status.step === 'success'
  const quoteError =
    fees.error ||
    quote.quoteError ||
    flow.capability?.reason ||
    (flow.amount.isInsufficientBalance ? 'Insufficient balance for funding and fees.' : null)
  const ready =
    source &&
    preview &&
    fees.ready &&
    !quoteError &&
    !quote.isQuoting &&
    sourceSpendCap !== undefined &&
    sourceSpendCap > 0n &&
    fees.destinationAmount === shortfall &&
    available.some((a) => assetPositionId(a) === assetPositionId(source))
  const gasSource = reserve?.fundingSource
  return (
    <div className="space-y-3 text-sm">
      <p className="font-medium">Stake {formatEther(amount)} SAFE on Ethereum</p>
      <p>
        Use {formatEther(amount - shortfall)} SAFE from this wallet and fund {paymentAmount} SAFE
        through Spice Flow.
      </p>
      <p className="text-xs text-text-muted">
        Validator commission {formatPercentFromRate(order.commission, 1)} on rewards. Rewards vary.
      </p>
      {status.finalizationError ? (
        <>
          <p role="alert">The transaction was sent. Verify your stake before continuing.</p>
          <Button onClick={flow.retryFinalization}>Verify stake</Button>
        </>
      ) : busy || pending ? (
        <>
          <p role="status">
            {status.finalizing
              ? 'Verifying your stake…'
              : status.statusMsg || 'Checking the original transactions…'}
          </p>
          {active && !busy && (
            <Button
              disabled={chainId !== 1 || !status.canResumeExternalAction}
              onClick={continueStake}
            >
              Continue original stake
            </Button>
          )}
        </>
      ) : (
        <>
          <label className="block">
            <span className="eyebrow">Fund with</span>
            <select
              className="mt-1 w-full rounded-md border border-border bg-bg-sunken p-2"
              value={source ? assetPositionId(source) : ''}
              onChange={(e) => {
                setError('')
                setSource(available.find((a) => assetPositionId(a) === e.target.value) ?? null)
              }}
            >
              <option value="">
                {assets.loading ? 'Checking balances…' : 'Choose a token and network'}
              </option>
              {available.map((a) => (
                <option key={assetPositionId(a)} value={assetPositionId(a)}>
                  {units(a.balance, a)} · {getChainName(a.chainId)} ·{' '}
                  {a.location === 'external' ? 'Connected wallet' : 'Spice Flow'}
                </option>
              ))}
            </select>
          </label>
          {!assets.loading && !available.length && (
            <p role="status">{assets.error || 'No eligible funding balance found.'}</p>
          )}
          {source &&
            (ready ? (
              <>
                <p className="font-medium break-words">
                  Maximum spend {units(sourceSpendCap, source)} on {getChainName(source.chainId)}
                </p>
                <div className="space-y-1 text-xs text-text-muted">
                  <p>
                    Network and bridge costs{' '}
                    {units(
                      preview.gasFee + (preview.bridgeFee ?? 0n) - (reserve?.feeAmount ?? 0n),
                      preview,
                    )}
                  </p>
                  <p>Spicenet fee {units(preview.spicenetFee, preview)}</p>
                  {reserve && reserve.nativeAmount > 0n && (
                    <p>
                      Gas top-up {formatEther(reserve.nativeAmount)} ETH ·{' '}
                      {gasSource
                        ? units(gasSource.amount, gasSource.asset) +
                          ' extra on ' +
                          getChainName(gasSource.asset.chainId)
                        : units(reserve.feeAmount, preview) + ' included'}
                    </p>
                  )}
                  <p>
                    {source.location === 'external' && 'Source wallet gas is separate. '}Maximum
                    slippage 1%. Confirm Ethereum gas in your wallet.
                  </p>
                  <details className="break-all">
                    <summary>Wallet and contract details</summary>
                    {!source.isNative && <p>Source token {source.address}</p>}
                    <p>Funding wallet {embedded}</p>
                    <p>Stake owner {owner}</p>
                    <p>Staking contract {staking}</p>
                  </details>
                </div>
              </>
            ) : (
              <p role="status">{quoteError || 'Checking route and fees…'}</p>
            ))}
          {source && (
            <p>
              After delivery, approve exactly {formatEther(amount)} SAFE for{' '}
              {truncateStakeAddress(staking)} and confirm the stake from your connected wallet.
            </p>
          )}
          <Button disabled={!ready || !flow.canExecute || chainId !== 1} onClick={continueStake}>
            Fund and stake
          </Button>
        </>
      )}
      {problem && (
        <p role="alert" className="break-words text-danger">
          {problem}
        </p>
      )}
    </div>
  )
}
