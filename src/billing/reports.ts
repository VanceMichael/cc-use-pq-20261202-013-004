import { validWindow, type Window } from '../core.js';
import type { Invoice, Order } from '../orders/contracts.js';
import { billedUsage, currentTotal } from '../orders/corrections.js';
import type { State } from '../store.js';

interface Rollup {
    orders: number;
    unitMinutes: number;
    fees: number;
    metered: number;
    billed: number;
    wallet: number;
    voucher: number;
}

function emptyTotals(): Rollup {
    return { orders: 0, unitMinutes: 0, fees: 0, metered: 0, billed: 0, wallet: 0, voucher: 0 };
}

function collect(totals: Rollup, invoice: Invoice, usage: number, total: number): void {
    totals.orders += 1;
    totals.unitMinutes += usage;
    totals.fees += invoice.fee;
    totals.metered += total - invoice.fee;
    totals.billed += total;
    totals.wallet += invoice.wallet;
    totals.voucher += invoice.voucher;
}

function currentInvoice(state: State, order: Order): Invoice {
    const invoice = order.invoice!;
    const usage = billedUsage(state, order);
    const total = currentTotal(state, order);
    return {
        ...invoice,
        usage,
        metered: total - invoice.fee,
        total,
        wallet: invoice.wallet + correctionsOf(state, order).reduce((sum, item) => sum + (item.settlement?.wallet ?? 0), 0),
        voucher: invoice.voucher + correctionsOf(state, order).reduce((sum, item) => sum + (item.settlement?.voucher ?? 0), 0),
    };
}

function correctionsOf(state: State, order: Order) {
    return (order.adjustments ?? []).map(id => state.adjustments[id])
        .filter(item => item && item.kind === 'applied');
}

function matchesLedger(state: State, order: Order, invoice: Invoice) {
    const commitment = state.ledger.commitments[order.id];
    if (!commitment || order.status !== 'settled') {
        return false;
    }
    const adjusted = currentInvoice(state, order);
    const receipts = state.ledger.receipts;
    return receipts[invoice.receipt] === order.id
        && commitment.receipt === order.invoice!.receipt
        && commitment.state === 'closed'
        && commitment.walletPaid === order.invoice!.wallet
        && commitment.voucherPaid === order.invoice!.voucher
        && adjusted.voucher + adjusted.wallet === adjusted.total
        && adjusted.fee + adjusted.metered === adjusted.total
        && correctionsOf(state, order).every(item => receipts[item.settlement!.receipt] === order.id);
}

export function reconciliation(state: State, window: Window, limit: number, after?: string, supplier?: string) {
    validWindow(window, 90 * 1440);
    const groups = new Map<string, Rollup>();
    const total = emptyTotals();
    const issues = [];
    const lines = [];
    for (const order of Object.values(state.orders).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
        const invoice = order.invoice;
        if (!invoice || invoice.at < window.start || invoice.at >= window.end || (supplier && order.supplier !== supplier)) {
            continue;
        }
        const adjusted = currentInvoice(state, order);
        const rollup = groups.get(order.supplier) ?? emptyTotals();
        collect(rollup, adjusted, adjusted.usage, adjusted.total);
        groups.set(order.supplier, rollup);
        collect(total, adjusted, adjusted.usage, adjusted.total);
        const reconciled = matchesLedger(state, order, adjusted);
        if (!reconciled) {
            issues.push({ orderId: order.id, receipt: invoice.receipt });
        }
        if ((!after || order.id > after) && lines.length <= limit) {
            lines.push({ orderId: order.id, tenant: order.tenant, supplier: order.supplier,
                invoice: adjusted, reconciled, corrections: correctionsOf(state, order).length });
        }
    }
    const page = lines.slice(0, limit);
    return {
        ...window,
        total,
        suppliers: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([id, rollup]) => ({ id, ...rollup })),
        page,
        next: lines.length > limit ? page.at(-1)?.orderId : null,
        issues,
    };
}
