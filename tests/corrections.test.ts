import assert from 'node:assert/strict';
import test from 'node:test';
import { at, alternate, book, connect, dispatcher, finance, reading, request, seed, stamp, supplier, tenant } from './support.js';
import type { Desk } from './support.js';

// 12:05-12:25 ran, the supplier first billed 12 minutes of which 5 were idle time.
async function settled(h: Desk, receipts: { receipt: string; start: string; end: string; unitMinutes: number }[] = [
    { receipt: 'usage', start: '12:05', end: '12:25', unitMinutes: 12 },
], amount = 800) {
    await seed(h, 2, amount);
    await book(h);
    h.time('12:05');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:25');
    await h.send('/orders/order/close-service', supplier, {});
    for (const item of receipts) {
        await h.send('/orders/order/readings', supplier, reading(item.receipt, item.start, item.end, item.unitMinutes));
    }
    const bill = await h.send('/orders/order/invoice', finance, { receipt: 'bill' });
    assert.equal(bill.result.invoice.total, 34);
    return bill;
}

test('整张回执更正后旧账单保留，按原价生成退补凭据并进入对账', async t => {
    const h = await connect(t);
    await settled(h);
    h.time('12:40');
    const submitted = await h.send('/orders/order/corrections', supplier, {
        id: 'fix', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '把空闲机器的时间计入了实报用量',
    });
    assert.equal(submitted.result.correction.classification, 'new');
    const pending = await h.get('/corrections/fix', supplier);
    assert.equal(pending.pendingUsage, -5);
    assert.equal(pending.pendingMoney, -10);
    assert.equal(pending.billedUsage, 12);
    assert.equal(pending.needsConsent, false);
    assert.equal((await h.get('/operations/pending')).correctionsToBill[0].corrections[0].id, 'fix');
    const applied = await h.send('/corrections/fix/apply', finance, { receipt: 'refund-1' });
    assert.deepEqual(applied.result.settlement, {
        receipt: 'refund-1', at: stamp('12:40'), deltaUsage: -5, deltaMoney: -10, voucher: 0, wallet: -10,
    });
    const invoice = await h.get('/invoices/bill', tenant);
    assert.equal(invoice.invoice.total, 34);
    assert.equal(invoice.corrections[0].receipt, 'refund-1');
    assert.equal(invoice.current.total, 24);
    const account = await h.get('/wallets/studio', tenant);
    assert.equal(account.wallet.spent, 24);
    assert.equal(account.wallet.available, 776);
    assert.deepEqual(account.problems, []);
    assert.equal(account.entries.at(-1).kind, 'refund');
    const order = await h.get('/orders/order', tenant);
    assert.equal(order.billed.usage, 7);
    assert.equal(order.billed.total, 24);
    const reconcile = await h.get('/operations/reconcile?start=' + at('09:00') + '&end=' + at('13:00'), finance);
    assert.equal(reconcile.total.unitMinutes, 7);
    assert.equal(reconcile.total.billed, 24);
    assert.deepEqual(reconcile.issues, []);
    assert.equal(reconcile.page[0].corrections, 1);
});

test('只更正一段必须报出剩余用量，不能按时长摊开', async t => {
    const h = await connect(t);
    await settled(h, [{ receipt: 'usage', start: '12:05', end: '12:25', unitMinutes: 12 }]);
    h.time('12:40');
    await h.fail('/orders/order/corrections', supplier, {
        id: 'slice', receipt: 'usage', start: at('12:05'), end: at('12:15'),
        unitMinutes: 2, reason: '前段空闲',
    }, 422, 'correction_basis');
    const submitted = await h.send('/orders/order/corrections', supplier, {
        id: 'slice', receipt: 'usage', start: at('12:05'), end: at('12:15'),
        unitMinutes: 2, remainderUnitMinutes: 7, reason: '前段空闲',
    });
    assert.equal(submitted.result.correction.originalUnitMinutes, 5);
    assert.equal(submitted.result.correction.remainderUnitMinutes, 7);
    assert.equal((await h.get('/corrections/slice', supplier)).pendingUsage, -3);
    await h.fail('/orders/order/corrections', supplier, {
        id: 'slice-2', receipt: 'usage', start: at('12:05'), end: at('12:15'),
        unitMinutes: 2, remainderUnitMinutes: 9, reason: '另一份待审申请',
    }, 409, 'correction_conflict');
});

test('多次更正同一段区分后续订正、旧版重送与待审冲突', async t => {
    const h = await connect(t);
    await settled(h);
    h.time('12:40');
    const first = await h.send('/orders/order/corrections', supplier, {
        id: 'v1', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '扣除空闲',
    });
    const resend = await h.send('/orders/order/corrections', supplier, {
        id: 'v1-resend', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '重送同一版本',
    });
    assert.equal(resend.result.correction.id, 'v1');
    assert.equal(resend.result.duplicate, true);
    await h.fail('/orders/order/corrections', supplier, {
        id: 'v1-competing', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 6, reason: '另一份申请',
    }, 409, 'correction_conflict');
    await h.send('/corrections/v1/apply', finance, { receipt: 'r1' });
    const superseded = await h.send('/orders/order/corrections', supplier, {
        id: 'v2', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 6, reason: '按最新计量订正', supersedes: 'v1',
    });
    assert.equal(superseded.result.correction.classification, 'subsequent');
    assert.equal((await h.get('/corrections/v1', supplier)).kind, 'superseded');
    await h.fail('/corrections/v1/apply', finance, { receipt: 'r1' }, 409, 'correction_not_pending');
    const second = await h.send('/corrections/v2/apply', finance, { receipt: 'r2' });
    assert.equal(second.result.settlement.deltaUsage, -1);
    assert.equal((await h.get('/orders/order', supplier)).billed.total, 22);
    // A later version can still be replaced by yet another correction on the same interval.
    const third = await h.send('/orders/order/corrections', supplier, {
        id: 'v3', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 5, reason: '再次订正', supersedes: 'v2',
    });
    assert.equal(third.result.correction.classification, 'subsequent');
    const refund = await h.send('/corrections/v3/apply', finance, { receipt: 'r3' });
    assert.equal(refund.result.settlement.deltaUsage, -1);
    assert.equal((await h.get('/wallets/studio', tenant)).wallet.spent, 20);
});

test('补付须企业再次同意，退回已到期算力券的金额只留在原券历史', async t => {
    const h = await connect(t);
    await seed(h, 2, 800);
    await h.send('/vouchers', finance, { id: 'grant', tenant: tenant.id, region: 'east', expiresAt: at('14:00'), amount: 25 });
    await book(h, { ...request(), voucherId: 'grant' });
    h.time('12:05');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:25');
    await h.send('/orders/order/close-service', supplier, {});
    await h.send('/orders/order/readings', supplier, reading('usage', '12:05', '12:25', 12));
    const bill = await h.send('/orders/order/invoice', finance, { receipt: 'bill' });
    assert.equal(bill.result.invoice.voucher, 25);
    assert.equal(bill.result.invoice.wallet, 9);

    // Refund five idle minutes: the voucher share goes back only to the voucher's history.
    h.time('12:40');
    await h.send('/orders/order/corrections', supplier, {
        id: 'refund', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '扣除空闲',
    });
    await h.send('/corrections/refund/apply', finance, { receipt: 'refund-1' });
    let account = await h.get('/wallets/studio', tenant);
    assert.equal(account.vouchers[0].redeemed, 18);
    assert.equal(account.vouchers[0].available, 7);
    assert.equal(account.wallet.available, 794);
    h.time('15:00');
    account = await h.get('/wallets/studio', tenant);
    assert.equal(account.vouchers[0].available, 0);
    assert.equal(account.vouchers[0].redeemed, 18);
    assert.deepEqual(account.problems, []);
    assert.deepEqual(account.entries.filter((e: {voucher?: string}) => e.voucher).map((e: {kind:string; amount:number}) => [e.kind, e.amount]),
        [['hold', 25], ['charge', 25], ['refund', 7]]);

    // A positive correction needs fresh enterprise consent before it can be charged.
    h.time('16:00');
    await h.send('/orders/order/corrections', supplier, {
        id: 'extra', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 13, reason: '补报少计的用量', supersedes: 'refund',
    });
    await h.fail('/corrections/extra/apply', finance, { receipt: 'charge-1' }, 422, 'customer_consent_required');
    await h.fail('/corrections/extra/consent', tenant, { amount: 9 }, 422, 'consent_short');
    await h.send('/corrections/extra/consent', tenant, { amount: 12 });
    const charged = await h.send('/corrections/extra/apply', finance, { receipt: 'charge-1' });
    assert.deepEqual(charged.result.settlement, {
        receipt: 'charge-1', at: stamp('16:00'), deltaUsage: 6, deltaMoney: 12, voucher: 0, wallet: 12,
    });
    await h.fail('/corrections/extra/apply', finance, { receipt: 'charge-2' }, 409, 'correction_not_pending');
    await h.fail('/corrections/extra/apply', finance, { receipt: 'charge-1' }, 409, 'correction_not_pending');
    account = await h.get('/wallets/studio', tenant);
    assert.equal(account.wallet.spent, 18);
    assert.equal(account.wallet.available, 782);
    assert.deepEqual(account.problems, []);
});

test('驳回保留原账与理由，未涉及的订单与回执照常可查', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    await book(h, request('other-order', 'pool', '13:00', '14:00'));
    h.time('12:05');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:25');
    await h.send('/orders/order/close-service', supplier, {});
    await h.send('/orders/order/readings', supplier, reading('usage', '12:05', '12:25', 12));
    await h.send('/orders/order/invoice', finance, { receipt: 'bill' });
    h.time('12:40');
    await h.send('/orders/order/corrections', supplier, {
        id: 'bad', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 2, reason: '供应商声称设备空转',
    });
    await h.fail('/corrections/bad/reject', supplier, { reason: '不同意' }, 403, 'forbidden');
    const rejected = await h.send('/corrections/bad/reject', finance, { reason: '与现场记录不符' });
    assert.equal(rejected.result.kind, 'rejected');
    assert.equal(rejected.result.rejection, '与现场记录不符');
    const view = await h.get('/orders/order/corrections', tenant);
    assert.equal(view.billedUsage, 12);
    assert.equal(view.billedTotal, 34);
    assert.equal(view.received[0].unitMinutes, 12);
    assert.equal(view.corrections[0].reason, '供应商声称设备空转');
    assert.equal(view.corrections[0].kind, 'rejected');
    assert.equal((await h.get('/corrections/bad', supplier)).rejection, '与现场记录不符');
    await h.fail('/corrections/bad/apply', finance, { receipt: 'no' }, 409, 'correction_not_pending');
    const invoice = await h.get('/invoices/bill', tenant);
    assert.equal(invoice.current.total, 34);
    assert.deepEqual(invoice.corrections, []);
    assert.deepEqual((await h.get('/operations/pending')).correctionsToBill, []);
    assert.equal((await h.get('/orders/other-order', tenant)).status, 'reserved');
    await h.fail('/orders/order/corrections', dispatcher, {
        id: 'not-supplier', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 5, reason: '非供应商提交',
    }, 403, 'forbidden');
});

test('同段两次更正按原账与最新版本计算，回退凭据不重复扣付', async t => {
    const h = await connect(t);
    await settled(h);
    h.time('12:40');
    await h.send('/orders/order/corrections', supplier, {
        id: 'v1', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '第一次订正',
    });
    await h.send('/corrections/v1/apply', finance, { receipt: 'a1' });
    await h.fail('/orders/order/corrections', supplier, {
        id: 'v2', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 6, reason: '再次订正',
    }, 409, 'correction_needs_supersedes');
    await h.send('/orders/order/corrections', supplier, {
        id: 'v2', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 6, reason: '再次订正', supersedes: 'v1',
    });
    const applied = await h.send('/corrections/v2/apply', finance, { receipt: 'a2' });
    assert.equal(applied.result.settlement.deltaUsage, -1);
    assert.equal(applied.result.settlement.deltaMoney, -2);
    const order = await h.get('/orders/order', tenant);
    assert.equal(order.billed.usage, 6);
    assert.equal(order.billed.total, 22);
    const account = await h.get('/wallets/studio', tenant);
    assert.equal(account.wallet.spent, 22);
    assert.equal(account.wallet.available, 778);
    assert.deepEqual(account.problems, []);
    // The same receipt cannot be used for a second refund before the first one is released.
    await h.fail('/orders/other/corrections', supplier, { id: 'x', receipt: 'usage',
        start: at('12:05'), end: at('12:25'), unitMinutes: 1, reason: '无关' }, 404, 'missing');
});

test('供应商不能更正他人订单，未结清订单不能订正', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    h.time('12:05');
    await h.send('/orders/order/activate', supplier, {});
    await h.fail('/orders/order/corrections', supplier, {
        id: 'early', receipt: 'none', start: at('12:05'), end: at('12:10'),
        unitMinutes: 1, reason: '未结账就订正',
    }, 409, 'order_not_settled');
    h.time('12:25');
    await h.send('/orders/order/close-service', supplier, {});
    await h.send('/orders/order/readings', supplier, reading('usage', '12:05', '12:25', 12));
    await h.send('/orders/order/invoice', finance, { receipt: 'bill' });
    await h.fail('/orders/order/corrections', alternate, {
        id: 'foreign', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '他人订单',
    }, 403, 'forbidden');
    await h.fail('/orders/order/corrections', supplier, {
        id: 'missing-receipt', receipt: 'never-sent', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '不存在的回执',
    }, 404, 'correction_receipt_missing');
    await h.fail('/orders/order/corrections', supplier, {
        id: 'outside', receipt: 'usage', start: at('12:00'), end: at('12:10'),
        unitMinutes: 4, remainderUnitMinutes: 8, reason: '越界时段',
    }, 422, 'correction_window');
});

test('更正与订正凭据在重启后保持，重复请求编号重放原结果', async t => {
    const h = await connect(t);
    await settled(h);
    h.time('12:40');
    const submitted = await h.send('/orders/order/corrections', supplier, {
        id: 'fix', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '扣除空闲分钟',
    }, 'submit-once');
    await h.send('/corrections/fix/apply', finance, { receipt: 'refund-1' }, 'apply-once');
    await h.close();
    const restored = await connect(t, h.file, '12:50');
    const replay = await restored.send('/orders/order/corrections', supplier, {
        id: 'fix', receipt: 'usage', start: at('12:05'), end: at('12:25'),
        unitMinutes: 7, reason: '扣除空闲分钟',
    }, 'submit-once');
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, submitted.result);
    const applied = await restored.send('/corrections/fix/apply', finance, { receipt: 'refund-1' }, 'apply-once');
    assert.equal(applied.replayed, true);
    const account = await restored.get('/wallets/studio', tenant);
    assert.equal(account.wallet.spent, 24);
    assert.equal(account.wallet.available, 776);
    assert.deepEqual(account.problems, []);
    const invoice = await restored.get('/invoices/bill', supplier);
    assert.equal(invoice.current.total, 24);
    assert.deepEqual(restored.errors, []);
});
