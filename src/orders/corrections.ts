import {
    absent, allow, conflict, duration, invalid, lookup, moneyProduct, owns, unique,
    validWindow, within, type Actor, type Minute,
} from '../core.js';
import type { State } from '../store.js';
import type { Reading } from '../metering/usage.js';
import { orderById, type Adjustment, type Order } from './contracts.js';

export interface CorrectionInput {
    id: string;
    orderId: string;
    receipt: string;
    start: Minute;
    end: Minute;
    unitMinutes: number;
    remainderUnitMinutes?: number;
    reason: string;
    supersedes?: string;
}

function readingFor(state: State, order: Order, receipt: string): Reading {
    const meter = state.meters[order.id];
    const reading = meter?.readings.find(item => item.receipt === receipt);
    if (!reading) {
        absent('correction_receipt_missing', '该订单没有接收过这张计量回执');
    }
    return reading;
}

function sameInterval(a: Adjustment, b: { receipt: string; start: Minute; end: Minute }): boolean {
    return a.receipt === b.receipt && a.start === b.start && a.end === b.end;
}

function activeVersions(state: State, orderId: string, receipt: string): Adjustment[] {
    return Object.values(state.adjustments).filter(item => item.orderId === orderId
        && item.receipt === receipt && item.kind !== 'superseded' && item.kind !== 'rejected'
        && item.supersededBy === undefined);
}

function appliedVersions(state: State, orderId: string): Adjustment[] {
    // A settlement keeps moving money even after a later correction supersedes that version.
    return Object.values(state.adjustments).filter(item => item.orderId === orderId && item.settlement !== undefined);
}

export function deltaUsage(correction: Adjustment): number {
    return correction.unitMinutes - correction.originalUnitMinutes;
}

export function currentTotal(state: State, order: Order): number {
    if (!order.invoice) {
        return 0;
    }
    return order.invoice.total + appliedVersions(state, order.id)
        .reduce((sum, item) => sum + (item.settlement?.deltaMoney ?? 0), 0);
}

export function billedUsage(state: State, order: Order): number {
    if (!order.invoice) {
        return 0;
    }
    return order.invoice.usage + appliedVersions(state, order.id)
        .reduce((sum, item) => sum + (item.settlement?.deltaUsage ?? 0), 0);
}

export function currentUsage(state: State, order: Order): number {
    const base = order.invoice?.usage ?? 0;
    return base + (order.adjustments ?? []).map(id => state.adjustments[id])
        .filter(item => item?.settlement !== undefined)
        .reduce((sum, item) => sum + (item.settlement?.deltaUsage ?? 0), 0);
}

export function billedVoucher(state: State, order: Order): number {
    if (!order.invoice) {
        return 0;
    }
    return order.invoice.voucher + appliedVersions(state, order.id)
        .reduce((sum, item) => sum + (item.settlement?.voucher ?? 0), 0);
}

function access(actor: Actor, order: Order): void {
    if (actor.role === 'tenant') {
        owns(actor, 'tenant', order.tenant);
    } else if (actor.role === 'supplier') {
        owns(actor, 'supplier', order.supplier);
    } else {
        allow(actor, 'dispatcher', 'finance');
    }
}

export function submit(state: State, actor: Actor, input: CorrectionInput, now: Minute) {
    const order = orderById(state.orders, input.orderId);
    owns(actor, 'supplier', order.supplier);
    if (order.status !== 'settled' || !order.invoice) {
        conflict('order_not_settled', '只有已经出账的订单可以用更正回执订正用量');
    }
    const reading = readingFor(state, order, input.receipt);
    validWindow(input, duration(reading));
    if (!within(input, reading)) {
        invalid('correction_window', '更正时段必须落在原计量回执覆盖的时段内');
    }
    const full = duration(input) === duration(reading);
    const segmentMax = moneyProduct(duration(input), order.units);
    if (input.unitMinutes > segmentMax) {
        invalid('usage_limit', '更正后的实报用量超过该时段订购资源的最大使用量');
    }
    if (!full && input.remainderUnitMinutes === undefined) {
        invalid('correction_basis', '只更正其中一段时必须同时报出原回执剩余部分的用量，不能按时长摊开');
    }
    const reportedRemainder = input.remainderUnitMinutes;
    if (full && reportedRemainder !== undefined && reportedRemainder !== 0) {
        invalid('correction_basis', '整张回执被更正时剩余部分只能为零');
    }
    if (!full) {
        const remainderMax = moneyProduct(duration(reading) - duration(input), order.units);
        if (reportedRemainder! < 0 || reportedRemainder! > remainderMax) {
            invalid('correction_basis', '原回执剩余部分的用量超出该部分可达到的范围');
        }
    }

    const prior = input.supersedes === undefined ? undefined : lookup(state.adjustments, input.supersedes, '用量更正');
    if (prior) {
        if (prior.orderId !== order.id || !sameInterval(prior, input)) {
            conflict('correction_prior', '所指的旧更正不属于同一订单的同一回执时段');
        }
        if (prior.kind === 'superseded' || prior.kind === 'rejected') {
            conflict('correction_prior', '所指的旧更正已经失效，不能作为这次订正的依据');
        }
    }

    // Identical content is a resend of the same version, not another correction.
    const exact = Object.values(state.adjustments).find(item => item.orderId === order.id
        && sameInterval(item, input) && item.unitMinutes === input.unitMinutes
        && item.remainderUnitMinutes === (full ? 0 : reportedRemainder));
    if (exact && input.supersedes === undefined) {
        if (exact.kind === 'superseded' || exact.kind === 'rejected') {
            conflict('correction_stale', '这是已被后续订正取代或已驳回的旧版本，请按当前有效记录核对');
        }
        return { correction: exact, detail: view(state, order, exact), duplicate: true };
    }

    const peers = activeVersions(state, order.id, input.receipt);
    if (!prior && peers.length) {
        if (peers.some(item => item.kind === 'pending')) {
            conflict('correction_conflict', '同一张回执已有另一份待审更正，先由财务处理或由供应商指明取代关系');
        }
        if (peers.some(item => item.kind === 'applied')) {
            conflict('correction_needs_supersedes', '该回执已经出过订正账，如需再次订正须声明所取代的旧更正');
        }
        // Only rejected versions remain: a fresh submission stands on its own.
    }

    let remainder: number;
    let baseline: number;
    if (prior) {
        // The effective value is whatever has already moved money for this interval; a
        // subsequent correction replaces that figure and only the difference changes hands.
        const settled = appliedVersions(state, order.id)
            .filter(item => sameInterval(item, input))
            .sort((a, b) => (a.appliedAt ?? 0) - (b.appliedAt ?? 0));
        baseline = settled.at(-1)?.unitMinutes ?? reading.unitMinutes;
        remainder = reading.unitMinutes - baseline;
        if (!full && reportedRemainder !== undefined && reportedRemainder !== remainder) {
            invalid('correction_basis', '剩余用量与当前生效的订正不一致');
        }
    } else {
        remainder = full ? 0 : reportedRemainder!;
        baseline = reading.unitMinutes - remainder;
        if (baseline < 0 || baseline > segmentMax) {
            invalid('correction_basis', '由剩余用量推出的原段用量超出该时段可达到的范围');
        }
    }

    unique(state.adjustments, input.id, '用量更正');
    const correction: Adjustment = {
        id: input.id,
        orderId: order.id,
        receipt: input.receipt,
        supplier: order.supplier,
        start: input.start,
        end: input.end,
        originalUnitMinutes: baseline,
        unitMinutes: input.unitMinutes,
        remainderUnitMinutes: remainder,
        reason: input.reason,
        acknowledgedAt: now,
        kind: 'pending',
        classification: prior ? 'subsequent' : 'new',
        supersedes: prior?.id,
    };
    if (prior) {
        prior.kind = 'superseded';
        prior.supersededBy = correction.id;
    }
    state.adjustments[correction.id] = correction;
    return { correction, detail: view(state, order, correction), duplicate: false };
}

export function consent(state: State, actor: Actor, id: string, amount: number, now: Minute): Adjustment {
    const correction = lookup(state.adjustments, id, '用量更正');
    const order = orderById(state.orders, correction.orderId);
    owns(actor, 'tenant', order.tenant);
    if (correction.kind !== 'pending') {
        conflict('correction_not_pending', '该更正已处理，不能再补同意');
    }
    const extra = deltaUsage(correction) * order.price.unitRate;
    if (extra <= 0) {
        invalid('consent_unneeded', '该更正不产生补付，无需企业追加同意');
    }
    if (amount < extra) {
        invalid('consent_short', '企业同意金额不足以覆盖这次补付');
    }
    if (correction.consent) {
        conflict('consent_exists', '该更正已经取得企业同意');
    }
    correction.consent = { amount, at: now, key: id };
    return correction;
}

export function reject(state: State, actor: Actor, id: string, reason: string, now: Minute): Adjustment {
    allow(actor, 'finance');
    const correction = lookup(state.adjustments, id, '用量更正');
    if (correction.kind !== 'pending') {
        conflict('correction_not_pending', '该更正已经处理，不能再次驳回');
    }
    correction.kind = 'rejected';
    correction.rejectedAt = now;
    correction.rejection = reason;
    return correction;
}

function voucherOf(state: State, order: Order): string | undefined {
    return state.ledger.commitments[order.id]?.voucherId;
}

export function apply(state: State, actor: Actor, id: string, receipt: string, now: Minute): Adjustment {
    allow(actor, 'finance');
    const correction = lookup(state.adjustments, id, '用量更正');
    if (correction.kind !== 'pending') {
        conflict('correction_not_pending', '该更正已经处理，不能重复扣付');
    }
    const order = orderById(state.orders, correction.orderId);
    if (order.status !== 'settled' || !order.invoice) {
        conflict('order_not_settled', '该订单已不再处于可出账状态');
    }
    const delta = deltaUsage(correction);
    const deltaMoney = moneyProduct(delta, order.price.unitRate);
    if (deltaMoney === 0) {
        conflict('correction_no_change', '更正后用量与原账一致，无需生成凭据');
    }
    const projected = currentTotal(state, order) + deltaMoney;
    if (deltaMoney > 0) {
        // The original commitment was fully consumed at settlement. Any new charge needs the
        // enterprise to accept it again, whether or not it happens to fit under the old ceiling.
        if (!correction.consent) {
            invalid('customer_consent_required', '补付费用须先取得企业同意后再入账');
        }
        if (deltaMoney > correction.consent.amount) {
            invalid('consent_short', '企业同意的追加额度不足以覆盖这次补付');
        }
    }
    unique(state.ledger.receipts, receipt, '结算回执');

    const invoice = order.invoice;
    const voucherId = voucherOf(state, order);
    const voucher = voucherId ? state.ledger.vouchers[voucherId] : undefined;
    let voucherPart = 0;
    if (deltaMoney > 0) {
        if (voucher && invoice.total > 0 && voucher.revokedAt === undefined && voucher.expiresAt > now) {
            const share = Math.floor(deltaMoney * invoice.voucher / invoice.total);
            const available = Math.max(0, voucher.amount - voucher.reserved - voucher.redeemed);
            voucherPart = Math.min(share, available);
        }
    } else {
        const refund = -deltaMoney;
        const paidVoucher = Math.min(billedVoucher(state, order), invoice.voucher);
        const share = invoice.total > 0 ? Math.floor(refund * invoice.voucher / invoice.total) : 0;
        voucherPart = -Math.min(share, Math.max(0, paidVoucher));
    }
    // Refunds against an expired or revoked voucher stay in its history but yield no usable balance.
    const walletPart = deltaMoney - voucherPart;

    const wallet = lookup(state.ledger.wallets, order.tenant, '账户');
    if (walletPart > 0 && wallet.credited - wallet.held - wallet.spent < walletPart) {
        conflict('insufficient_credit', '企业账户可用余额不足以补付这次订正');
    }
    if (walletPart < 0 && wallet.spent + walletPart < 0) {
        conflict('refund_exceeds_paid', '退款金额超过该企业已经支付的余额');
    }
    if (voucherPart > 0) {
        const usable = voucher!.amount - voucher!.reserved - voucher!.redeemed;
        if (usable < voucherPart) {
            conflict('voucher_empty', '原算力券的可用额度不足以补付这次订正');
        }
        voucher!.redeemed += voucherPart;
    } else if (voucherPart < 0) {
        if (voucher) {
            voucher.redeemed = Math.max(0, voucher.redeemed + voucherPart);
        }
    }
    wallet.spent += walletPart;
    state.ledger.receipts[receipt] = order.id;
    if (walletPart > 0) {
        state.ledger.entries.push({ key: receipt, tenant: order.tenant, kind: 'adjust', amount: walletPart, timestamp: now });
    } else if (walletPart < 0) {
        state.ledger.entries.push({ key: receipt, tenant: order.tenant, kind: 'refund', amount: -walletPart, timestamp: now });
    }
    if (voucherPart > 0) {
        state.ledger.entries.push({ key: receipt, tenant: order.tenant, voucher: voucherId, kind: 'adjust', amount: voucherPart, timestamp: now });
    } else if (voucherPart < 0 && voucherId) {
        state.ledger.entries.push({ key: receipt, tenant: order.tenant, voucher: voucherId, kind: 'refund', amount: -voucherPart, timestamp: now });
    }

    correction.kind = 'applied';
    correction.appliedAt = now;
    correction.settlement = { receipt, at: now, deltaUsage: delta, deltaMoney, voucher: voucherPart, wallet: walletPart };
    order.adjustments = [...(order.adjustments ?? []), correction.id];
    return correction;
}

export function view(state: State, order: Order, correction: Adjustment) {
    const delta = deltaUsage(correction);
    const money = delta * order.price.unitRate;
    const settled = correction.settlement !== undefined;
    const pending = correction.kind === 'pending';
    return {
        ...correction,
        deltaUsage: delta,
        billedUsage: settled ? correction.unitMinutes : correction.originalUnitMinutes,
        pendingUsage: pending ? delta : 0,
        settledMoney: settled ? (correction.settlement?.deltaMoney ?? 0) : 0,
        pendingMoney: pending ? money : 0,
        needsConsent: pending && money > 0,
        currentUsage: currentUsage(state, order),
        currentTotal: currentTotal(state, order),
    };
}

export function listFor(state: State, order: Order, actor: Actor) {
    access(actor, order);
    const meter = state.meters[order.id];
    const corrections = Object.values(state.adjustments)
        .filter(item => item.orderId === order.id)
        .sort((a, b) => a.acknowledgedAt - b.acknowledgedAt || a.id.localeCompare(b.id))
        .map(item => view(state, order, item));
    return {
        orderId: order.id,
        invoice: order.invoice ?? null,
        received: meter?.readings.map(reading => ({
            receipt: reading.receipt,
            start: reading.start,
            end: reading.end,
            unitMinutes: reading.unitMinutes,
            receivedAt: reading.receivedAt,
            sealed: meter.sealedAt !== undefined,
        })) ?? [],
        billedUsage: billedUsage(state, order),
        billedTotal: currentTotal(state, order),
        pendingCorrections: corrections.filter(item => item.kind === 'pending').length,
        corrections,
    };
}

export function correctionView(state: State, id: string, actor: Actor) {
    const correction = lookup(state.adjustments, id, '用量更正');
    const order = orderById(state.orders, correction.orderId);
    access(actor, order);
    return { ...view(state, order, correction), order: { id: order.id, tenant: order.tenant, supplier: order.supplier } };
}
