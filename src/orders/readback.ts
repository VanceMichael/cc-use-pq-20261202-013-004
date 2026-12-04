import { absent, allow, owns, type Actor, type Minute } from '../core.js';
import { getAllocation, getPool } from '../inventory/pools.js';
import { quoteById, orderById, viewOffer, type Order } from './contracts.js';
import { currentTotal, currentUsage } from './corrections.js';
import { summary } from '../metering/usage.js';
import type { State } from '../store.js';

function access(actor: Actor, tenant: string, supplier: string): void {
    if (actor.role === 'tenant') {
        owns(actor, 'tenant', tenant);
    } else if (actor.role === 'supplier') {
        owns(actor, 'supplier', supplier);
    } else {
        allow(actor, 'dispatcher', 'finance');
    }
}

export function quoteView(state: State, id: string, actor: Actor, now: Minute) {
    const offer = quoteById(state.quotes, id);
    access(actor, offer.tenant, offer.supplier);
    return viewOffer(offer, now);
}

export function orderView(state: State, id: string, actor: Actor) {
    const order = orderById(state.orders, id);
    access(actor, order.tenant, order.supplier);
    const meter = state.meters[id];
    return {
        ...order,
        allocation: getAllocation(state.inventory, order.id),
        metering: meter && summary(meter, order.end),
        billed: order.invoice ? {
            usage: currentUsage(state, order),
            total: currentTotal(state, order),
            corrections: (order.adjustments ?? []).length,
        } : null,
        commitment: actor.role !== 'supplier' ? state.ledger.commitments[id] : undefined,
    };
}

export function invoiceView(state: State, receipt: string, actor: Actor) {
    const id = state.ledger.receipts[receipt];
    if (!id) {
        absent('receipt_missing', '没有查到结算回执');
    }
    const record = orderById(state.orders, id);
    access(actor, record.tenant, record.supplier);
    const meter = state.meters[id];
    const pool = getPool(state.inventory, record.poolId);
    const correctionIds = record.adjustments ?? [];
    const corrections = correctionIds.map(cid => state.adjustments[cid])
        .filter(item => item.kind === 'applied')
        .map(item => ({ id: item.id, receipt: item.settlement!.receipt, at: item.settlement!.at,
            deltaUsage: item.settlement!.deltaUsage, deltaMoney: item.settlement!.deltaMoney,
            voucher: item.settlement!.voucher, wallet: item.settlement!.wallet, reason: item.reason }))
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    return {
        orderId: id,
        tenant: record.tenant,
        provider: { id: record.supplier, poolId: pool.id, region: record.region },
        price: record.price,
        outcome: record.outcome,
        billedWindow: record.effectiveStart === undefined ? null : {
            start: record.effectiveStart,
            end: record.effectiveEnd,
        },
        meterReceipts: meter?.readings.map(r => r.receipt) ?? [],
        invoice: record.invoice,
        corrections,
        current: {
            usage: currentUsage(state, record),
            total: currentTotal(state, record),
        },
        commitment: actor.role !== 'supplier' ? state.ledger.commitments[id] : undefined,
    };
}

export function allOrders(state: State, actor: Actor, status?: Order['status'], after?: string, limit = 30) {
    const ordered = Object.values(state.orders)
        .filter(item => (actor.role !== 'tenant' || actor.id === item.tenant)
            && (actor.role !== 'supplier' || actor.id === item.supplier)
            && (!status || status === item.status) && (!after || item.id > after))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        .slice(0, limit + 1);
    const visible = ordered.slice(0, limit);
    return { orders: visible, next: ordered.length > limit ? visible.at(-1)?.id : null };
}

export function pending(state: State, now: Minute, supplier?: string) {
    const unused = [];
    const live = [];
    const needsUse = [];
    const readyForBill = [];
    const correctionsToBill = [];
    for (const order of Object.values(state.orders).sort((a, b) => a.end - b.end || a.id.localeCompare(b.id))) {
        if (supplier && supplier !== order.supplier) {
            continue;
        }
        if (order.status === 'settled') {
            const open = Object.values(state.adjustments)
                .filter(item => item.orderId === order.id && item.kind === 'pending');
            if (open.length) {
                correctionsToBill.push({
                    id: order.id, supplier: order.supplier,
                    corrections: open.map(item => ({ id: item.id, deltaUsage: item.unitMinutes - item.originalUnitMinutes })),
                });
            }
            continue;
        }
        if (order.status === 'reserved') {
            if (now >= order.end) {
                unused.push({ id: order.id, end: order.end });
            }
            continue;
        }
        if (order.status === 'running') {
            live.push({ id: order.id, lastMinute: order.end, overdue: order.end <= now });
            continue;
        }
        if (order.status !== 'awaiting_usage') {
            continue;
        }
        const meter = state.meters[order.id];
        const view = meter && summary(meter, order.end);
        if (view?.gaps.length) {
            needsUse.push({ id: order.id, gaps: view.gaps, supplier: order.supplier });
        } else {
            readyForBill.push({ id: order.id, outcome: order.outcome, supplier: order.supplier });
        }
    }
    return { unused, live, needsUse, readyForBill, correctionsToBill };
}
