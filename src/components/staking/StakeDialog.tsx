import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { formatEther, isAddressEqual, type Address, type Hash } from 'viem'
import { useAccount, useBytecode } from 'wagmi'

import { TokenAmountField } from '@/components/staking/TokenAmountField'
import { AddressMono } from '@/components/ui/address-mono'
import { Button } from '@/components/ui/button'
import { TxCheckNotice } from '@/components/ui/tx-check-notice'
import { TxDialog } from '@/components/ui/tx-dialog'
import { TxStepper } from '@/components/ui/tx-stepper'
import { chain } from '@/config/chains'
import { getContractAddresses } from '@/config/contracts'
import { useApprovalFlow } from '@/hooks/useApprovalFlow'
import { useResetOnWalletChange } from '@/hooks/useResetOnWalletChange'
import { useSafeQueuedToast } from '@/hooks/useSafeQueuedToast'
import { useUserStakeOnValidator, useWithdrawDelay } from '@/hooks/useStakingReads'
import { useBatchStake, useStake, useStakeSimulation } from '@/hooks/useStakingWrites'
import { useTokenBalance } from '@/hooks/useTokenBalance'
import { useTxErrorToast } from '@/hooks/useTxErrorToast'
import { useTxSuccessNotify } from '@/hooks/useTxSuccessNotify'
import { useValidators } from '@/hooks/useValidators'
import { useWalletReady } from '@/hooks/useWalletReady'
import {
  formatTokenAmount,
  formatUnstakingDelayStat,
  safeParseEther,
  truncateStakeAddress,
} from '@/lib/format'
import {
  isEoaCode,
  safeToken,
  staking,
  type StakeOrder,
  type StakeReview,
} from '@/lib/stakeFunding'
import { approvalProgressDescription, resolveStakeSteps, stakeStepTitle } from '@/lib/stakeSteps'
import { resolveTxProgressPhase } from '@/lib/txProgress'

const StakeFunding = lazy(() => import('./StakeFunding'))
const contracts = getContractAddresses(chain.id)
const mainnetStake =
  chain.id === 1 &&
  isAddressEqual(contracts.token, safeToken) &&
  isAddressEqual(contracts.staking, staking)

type StakeDialogProps = {
  validator: Address
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function StakeDialog(props: StakeDialogProps) {
  const { address, connector } = useAccount()
  useResetOnWalletChange(() => props.onOpenChange(false))
  if (
    !mainnetStake ||
    !address ||
    !connector ||
    connector.id === 'safe' ||
    connector.type === 'safe' ||
    window.self !== window.top
  )
    return <StakeForm key={address} {...props} fundingEligible={false} />
  return <WalletStake key={address} {...props} owner={address} />
}

function WalletStake({ owner, ...props }: StakeDialogProps & { owner: Address }) {
  const code = useBytecode({ address: owner, chainId: 1 })
  return <StakeForm {...props} fundingEligible={code.isSuccess && isEoaCode(code.data)} />
}

function StakeForm({
  validator,
  open,
  onOpenChange,
  fundingEligible,
}: StakeDialogProps & { fundingEligible: boolean }) {
  const [funding, setFunding] = useState<{ review: StakeReview; order?: StakeOrder }>()
  const [fundingBusy, setFundingBusy] = useState(false)
  const [credit, setCredit] = useState<{ hash: Hash; amount: bigint }>()
  const [amount, setAmount] = useState('')
  const [showUnlimitedApproval, setShowUnlimitedApproval] = useState(false)
  const { walletReady, wrongNetwork, address } = useWalletReady()
  const { data: balance } = useTokenBalance()
  const parsedAmount = safeParseEther(amount)

  const { data: validators, isError: validatorsError } = useValidators()
  const validatorInfo = useMemo(
    () => validators?.find((x) => x.address.toLowerCase() === validator.toLowerCase()),
    [validators, validator],
  )
  const validatorLabel = validatorInfo?.label ?? truncateStakeAddress(validator)
  const validatorInactive = validatorInfo !== undefined && !validatorInfo.isActive
  const registryLoaded = validators !== undefined
  const validatorUnknown = registryLoaded && validatorInfo === undefined
  const stakeBlocked = !registryLoaded || validatorUnknown || validatorInactive

  const {
    needsApproval,
    approvalType,
    approvedInSession,
    isApprovalPending,
    isSigningApproval,
    isConfirmingApproval,
    isSafeApprovalQueued,
    approveExact,
    approveUnlimited,
    resetApprovalFlow,
    approvalTxHash,
  } = useApprovalFlow(parsedAmount)

  const {
    stake,
    isSigningTx,
    isConfirmingTx,
    isSuccess: isStaked,
    isSafeQueued: isStakeSafeQueued,
    error: stakeError,
    reset: resetStake,
    txHash: stakeTxHash,
  } = useStake()

  const {
    batchApproveAndStake,
    supportsBatching,
    isSigningTx: isBatchSigning,
    isConfirmingTx: isBatchConfirming,
    isSuccess: isBatchSuccess,
    isSafeQueued: isBatchSafeQueued,
    isReverted: isBatchReverted,
    error: batchError,
    reset: resetBatch,
    txHash: batchTxHash,
  } = useBatchStake()

  const { data: withdrawDelay } = useWithdrawDelay()
  const { data: stakeOnValidatorWei } = useUserStakeOnValidator(validator)

  const balanceValue = typeof balance === 'bigint' ? balance : undefined
  const hasZeroBalance = balanceValue !== undefined && balanceValue === 0n
  const insufficientBalance =
    balanceValue !== undefined && parsedAmount > 0n && parsedAmount > balanceValue
  const canFund =
    fundingEligible &&
    walletReady &&
    !stakeBlocked &&
    !validatorsError &&
    validatorInfo &&
    typeof stakeOnValidatorWei === 'bigint' &&
    withdrawDelay !== undefined &&
    balanceValue !== undefined
  function openFunding(resume: boolean) {
    if (
      !canFund ||
      !address ||
      !validatorInfo ||
      balanceValue === undefined ||
      typeof stakeOnValidatorWei !== 'bigint' ||
      withdrawDelay === undefined
    )
      return
    const review = {
      owner: address,
      validator,
      position: stakeOnValidatorWei,
      commission: validatorInfo.commission,
      delay: withdrawDelay,
    }
    if (resume) setFunding({ review })
    else if (parsedAmount > balanceValue) {
      setFunding({
        review,
        order: { ...review, amount: parsedAmount, shortfall: parsedAmount - balanceValue },
      })
    }
  }

  const canDelegate =
    !funding &&
    walletReady &&
    !stakeBlocked &&
    parsedAmount > 0n &&
    !needsApproval &&
    balanceValue !== undefined &&
    parsedAmount <= balanceValue

  const isBatchFlow = supportsBatching && needsApproval
  const isSafeQueued = isStakeSafeQueued || isSafeApprovalQueued || isBatchSafeQueued

  const txBusy =
    isSigningTx ||
    isConfirmingTx ||
    isBatchSigning ||
    isBatchConfirming ||
    isApprovalPending ||
    isStakeSafeQueued

  const txSucceeded = isStaked || isBatchSuccess || !!credit
  const stakeSteps = resolveStakeSteps({ supportsBatching, needsApproval, approvedInSession })
  const showStepper = !funding && stakeSteps.twoStep && !txSucceeded

  const stakeSimulation = useStakeSimulation(
    validator,
    parsedAmount,
    canDelegate && !txBusy && !txSucceeded,
  )

  const resetDialogState = useCallback(() => {
    setAmount('')
    setFunding(undefined)
    setCredit(undefined)
    setFundingBusy(false)
    setShowUnlimitedApproval(false)
    resetApprovalFlow()
    resetStake()
    resetBatch()
  }, [resetApprovalFlow, resetStake, resetBatch])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) resetDialogState()
      onOpenChange(next)
    },
    [onOpenChange, resetDialogState],
  )

  const delegLabel =
    stakeOnValidatorWei !== undefined && typeof stakeOnValidatorWei === 'bigint'
      ? formatTokenAmount(stakeOnValidatorWei)
      : '—'

  const walletBalanceLabel = balanceValue !== undefined ? formatTokenAmount(balanceValue) : '—'

  useSafeQueuedToast(isStakeSafeQueued)

  useTxSuccessNotify(isStaked, () => {
    toast.success('Stake confirmed', {
      description: `${amount || '0'} SAFE is now staked to ${validatorLabel}.`,
    })
  })

  useTxSuccessNotify(isBatchSuccess, () => {
    toast.success('Approval and stake confirmed', {
      description: `${amount || '0'} SAFE approved and staked to ${validatorLabel}.`,
    })
  })

  useTxErrorToast(stakeError, 'Stake did not go through')
  useTxErrorToast(batchError, 'Approve and stake did not go through')

  useEffect(() => {
    if (!isBatchReverted) return

    toast.error('Batch reverted onchain', {
      description: 'The network rejected the approve-and-stake batch. Nothing was staked.',
    })
    resetBatch()
  }, [isBatchReverted, resetBatch])

  const showTxProgress = txBusy || txSucceeded
  const txProgressPhase = resolveTxProgressPhase({
    isSuccess: txSucceeded,
    isSafeQueued,
    isSigning: isSigningTx || isBatchSigning || isSigningApproval,
  })
  const progressTxHash = txSucceeded
    ? (credit?.hash ?? stakeTxHash ?? batchTxHash)
    : isSigningApproval || isConfirmingApproval
      ? approvalTxHash
      : isBatchSigning || isBatchConfirming
        ? batchTxHash
        : stakeTxHash
  const progressDescription = txSucceeded
    ? `Staked ${credit ? formatEther(credit.amount) : amount || '0'} SAFE to ${validatorLabel}.`
    : isSigningApproval || isConfirmingApproval
      ? approvalProgressDescription(amount, approvalType)
      : undefined

  const progress = showTxProgress
    ? {
        phase: txProgressPhase,
        txHash: progressTxHash,
        description: progressDescription,
        children: showStepper ? <TxStepper steps={stakeSteps.steps} className="mb-6" /> : null,
      }
    : null

  const actions = funding ? null : fundingEligible && insufficientBalance ? (
    <Button type="button" disabled={!canFund} onClick={() => openFunding(false)}>
      Fund from another chain
    </Button>
  ) : isBatchFlow ? (
    <Button
      type="button"
      className="font-semibold"
      disabled={
        stakeBlocked ||
        parsedAmount === 0n ||
        insufficientBalance ||
        isBatchSigning ||
        isBatchConfirming
      }
      onClick={() => batchApproveAndStake(validator, parsedAmount)}
    >
      Approve & stake
    </Button>
  ) : needsApproval ? (
    <>
      {approvalType !== 'unlimited' && (
        <Button
          type="button"
          className="font-semibold"
          disabled={stakeBlocked || isApprovalPending || parsedAmount === 0n}
          onClick={approveExact}
        >
          Approve SAFE
        </Button>
      )}
      {approvalType !== 'exact' && showUnlimitedApproval && (
        <Button
          type="button"
          variant="outline"
          disabled={stakeBlocked || isApprovalPending || parsedAmount === 0n}
          onClick={approveUnlimited}
        >
          Approve unlimited
        </Button>
      )}
      {approvalType !== 'exact' && approvalType !== 'unlimited' && !showUnlimitedApproval && (
        <button
          type="button"
          className="text-sm text-text-muted underline-offset-4 hover:text-text hover:underline"
          disabled={stakeBlocked || isApprovalPending || parsedAmount === 0n}
          onClick={() => setShowUnlimitedApproval(true)}
        >
          Use unlimited approval instead
        </button>
      )}
    </>
  ) : (
    <Button
      type="button"
      className="font-semibold"
      disabled={!canDelegate || isSigningTx || isConfirmingTx}
      onClick={() => stake(validator, parsedAmount)}
    >
      Stake
    </Button>
  )

  return (
    <TxDialog
      open={open}
      onOpenChange={handleOpenChange}
      title="Stake SAFE"
      progress={progress}
      {...(showStepper ? { progressTitle: stakeStepTitle(stakeSteps.current) } : {})}
      networkSwitchInProgress={fundingBusy}
      dismissLocked={fundingBusy || isSigningTx || isBatchSigning || isSigningApproval}
      cancelDisabled={txBusy || fundingBusy}
      footerClassName="flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-end"
      actions={actions}
    >
      <div className="flex flex-col gap-1">
        <span className="eyebrow">Validator</span>
        <div className="rounded-md border border-border bg-bg-sunken px-3 py-2.5">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium text-text">{validatorLabel}</span>
            <AddressMono value={validator} compact className="-ml-0.5 justify-start text-left" />
          </div>
        </div>
        <p className="text-sm text-text-muted">
          Current delegation:{' '}
          <span className="font-mono tabular-nums text-text">{delegLabel} SAFE</span>
        </p>
      </div>

      {validatorsError ? (
        <p
          className="rounded-md border border-border bg-bg-sunken px-3.5 py-3 text-sm text-text-muted"
          role="alert"
        >
          Failed to load validators. Staking is unavailable until the validator list can be
          verified.
        </p>
      ) : validatorUnknown ? (
        <p
          className="rounded-md border border-border bg-bg-sunken px-3.5 py-3 text-sm text-text-muted"
          role="alert"
        >
          This address is not in the validator registry. Staking to unknown validators is disabled.
        </p>
      ) : validatorInactive ? (
        <p className="rounded-md border border-border bg-bg-sunken px-3.5 py-3 text-sm text-text-muted">
          This validator is inactive. New stakes are not accepted, but you can still unstake an
          existing delegation.
        </p>
      ) : null}

      {funding &&
      address &&
      isAddressEqual(address, funding.review.owner) &&
      isAddressEqual(validator, funding.review.validator) ? (
        <Suspense fallback={<p role="status">Opening funding…</p>}>
          <StakeFunding {...funding} onBusy={setFundingBusy} onCredit={setCredit} />
        </Suspense>
      ) : (
        <>
          <TokenAmountField
            inputId="stake-amount"
            hintId="stake-hint"
            value={amount}
            onChange={setAmount}
            disabled={stakeBlocked || (hasZeroBalance && !fundingEligible) || wrongNetwork}
            invalid={insufficientBalance && !hasZeroBalance && !fundingEligible}
            {...(balanceValue !== undefined ? { maxAmount: balanceValue } : {})}
            maxDisabled={
              stakeBlocked || hasZeroBalance || balanceValue === undefined || wrongNetwork
            }
            hintLabel="Wallet balance"
            hintValue={walletBalanceLabel}
            {...(insufficientBalance && !hasZeroBalance && !fundingEligible
              ? { errorMessage: 'Insufficient SAFE.' }
              : {})}
            {...(hasZeroBalance && !fundingEligible
              ? { emptyMessage: 'You do not have enough SAFE to stake.' }
              : {})}
          />

          {fundingEligible && !txBusy && (
            <Button
              type="button"
              variant="link"
              disabled={!canFund}
              onClick={() => openFunding(true)}
            >
              Check previous funding
            </Button>
          )}
          <TxCheckNotice simulation={stakeSimulation} />

          {showStepper ? <TxStepper steps={stakeSteps.steps} /> : null}
          {isBatchFlow ? (
            <p className="m-0 text-xs text-text-muted">
              Your wallet bundles the approval and the stake into one confirmation.
            </p>
          ) : null}
        </>
      )}
      <div className="border-t border-border">
        <div className="pt-3 pb-0.5 font-mono text-3xs font-medium uppercase tracking-caps-lg text-text-subtle">
          Before you stake
        </div>
        <StakeDisclosureTerm
          k="Unstake cooldown"
          v={withdrawDelay !== undefined ? formatUnstakingDelayStat(withdrawDelay) : '—'}
          mono
          warn
        />
        <StakeDisclosureTerm
          k="Source of SAFE tokens"
          v={
            address ? (
              <AddressMono value={address} compact className="justify-end text-text" />
            ) : (
              '—'
            )
          }
        />
      </div>
    </TxDialog>
  )
}

function StakeDisclosureTerm({
  k,
  v,
  mono,
  warn,
  last,
}: {
  k: string
  v: ReactNode
  mono?: boolean
  warn?: boolean
  last?: boolean
}) {
  return (
    <div
      className={
        'flex items-center justify-between gap-4 py-2.5 ' +
        (last ? '' : 'border-b border-border-faint')
      }
    >
      <span className="text-sm text-text-muted">{k}</span>
      <span
        className={
          'text-right text-sm font-medium ' +
          (warn ? 'text-warning ' : 'text-text ') +
          (mono && typeof v === 'string' ? 'font-mono tabular-nums' : '')
        }
      >
        {v}
      </span>
    </div>
  )
}
