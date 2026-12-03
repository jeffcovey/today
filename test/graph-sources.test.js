/**
 * Finance graphs: what a month's total counts.
 *
 * The finance source summed every row, so a graph double-counted a
 * transaction both YNAB plugins hold, plotted scheduled projections into the
 * future, and counted both legs of a transfer, once as expense and once as
 * income. It now counts what bin/finance counts.
 */

import Database from 'better-sqlite3';
import { buildQuery, getMetrics } from '../src/graph-sources.js';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE financial_transactions (
    id TEXT PRIMARY KEY, source TEXT, date DATE, account TEXT, payee TEXT,
    category TEXT, category_group TEXT, amount REAL,
    scheduled INTEGER DEFAULT 0, transfer INTEGER DEFAULT 0, superseded_by TEXT
  )`);
  return db;
}

function insert(db, rows) {
  const ins = db.prepare(`INSERT INTO financial_transactions
    (id, source, date, account, payee, category, category_group, amount, scheduled, transfer, superseded_by)
    VALUES (@id, 'ynab-api/p', @date, 'Checking', @payee, @category, @category_group, @amount,
            @scheduled, @transfer, @superseded_by)`);
  for (const r of rows) {
    ins.run({ payee: '', scheduled: 0, transfer: 0, superseded_by: null, category: '', category_group: '', ...r });
  }
}

// A date in last month, so the rows fall inside a one-year window and are not
// in the future whenever the suite runs.
function lastMonth(day) {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return `${d.toISOString().slice(0, 7)}-${String(day).padStart(2, '0')}`;
}

function nextYear() {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

const run = (db, metric) => db.prepare(buildQuery('finance', metric, '-1 year')).raw().all();

describe('finance graph source', () => {
  let db;

  beforeEach(() => {
    db = makeDb();
    insert(db, [
      { id: 'patreon', date: lastMonth(6), payee: 'Patreon', category: 'Patreon', category_group: 'OlderGay.Men', amount: 1800 },
      { id: 'railway', date: lastMonth(25), payee: 'Railway', category: 'Railway', category_group: 'OlderGay.Men', amount: -200 },
      { id: 'aws', date: lastMonth(3), payee: 'AWS', category: 'AWS', category_group: 'OlderGay.Men', amount: -400 },
      { id: 'rent', date: lastMonth(10), payee: 'Guest', category: 'Rented Rooms', category_group: 'Income', amount: 900 },
      { id: 'food', date: lastMonth(12), payee: 'Publix', category: 'Groceries', category_group: 'Food', amount: -150 },
      // The same AWS charge from a lower-precedence source
      { id: 'aws-csv', date: lastMonth(3), payee: 'AWS', category: 'AWS', category_group: 'OlderGay.Men', amount: -400, superseded_by: 'aws' },
      // A projection, not something that happened
      { id: 'aws-next', date: nextYear(), payee: 'AWS', category: 'AWS', category_group: 'OlderGay.Men', amount: -400, scheduled: 1 },
      // Both legs of a transfer between the user's own accounts
      { id: 'xfer-out', date: lastMonth(15), payee: 'Transfer : Savings', amount: -5000, transfer: 1 },
      { id: 'xfer-in', date: lastMonth(15), payee: 'Transfer : Checking', amount: 5000, transfer: 1 }
    ]);
  });

  afterEach(() => db.close());

  test('a category group splits into its income and its expenses', () => {
    expect(run(db, 'OlderGay.Men: Income')).toEqual([[lastMonth(1).slice(0, 7), 1800, '$']]);
    expect(run(db, 'OlderGay.Men: Expenses')).toEqual([[lastMonth(1).slice(0, 7), 600, '$']]);
  });

  test('superseded, scheduled and transfer rows are not counted', () => {
    expect(run(db, 'Expenses')).toEqual([[lastMonth(1).slice(0, 7), 750, '$']]);
    expect(run(db, 'Income')).toEqual([[lastMonth(1).slice(0, 7), 2700, '$']]);
  });

  test('a plain group name is still its net total', () => {
    expect(run(db, 'OlderGay.Men')).toEqual([[lastMonth(1).slice(0, 7), 1200, '$']]);
  });

  test('a group name with a quote is escaped', () => {
    insert(db, [{ id: 'q', date: lastMonth(2), category_group: "Jeff's Stuff", amount: -5 }]);
    expect(run(db, "Jeff's Stuff: Expenses")).toEqual([[lastMonth(1).slice(0, 7), 5, '$']]);
  });

  test('each group is listed with its income and expenses metrics, named in the description', () => {
    const metrics = getMetrics('finance', db);
    const names = metrics.map(m => m.name);
    expect(names).toEqual(expect.arrayContaining([
      'OlderGay.Men', 'OlderGay.Men: Income', 'OlderGay.Men: Expenses'
    ]));
    // bin/graph metrics prints only the description, so it must carry the name
    for (const m of metrics.filter(m => m.name.startsWith('OlderGay.Men'))) {
      expect(m.description.startsWith(m.name)).toBe(true);
    }
  });

  test('a group literally named "<x>: Income" keeps its meaning', () => {
    insert(db, [
      { id: 'lit-1', date: lastMonth(4), category_group: 'Business: Income', amount: -30 },
      { id: 'lit-2', date: lastMonth(5), category_group: 'Business: Income', amount: 100 },
      { id: 'biz', date: lastMonth(5), category_group: 'Business', amount: 999 }
    ]);
    // Its net total, as before, not Business's inflows
    expect(run(db, 'Business: Income')).toEqual([[lastMonth(1).slice(0, 7), 70, '$']]);
    // No directional metric is offered under the literal name, and only once
    const names = getMetrics('finance', db).map(m => m.name);
    expect(names.filter(n => n === 'Business: Income')).toHaveLength(1);
    expect(names).toContain('Business: Expenses');
  });
});

describe('Debt', () => {
  const iso = (d) => d.toISOString().slice(0, 10);
  const daysAgo = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return iso(d); };
  // The last day of the month `back` months before this one.
  const monthEnd = (back) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - back + 1); d.setUTCDate(0); return iso(d); };

  function debtDb() {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE financial_transactions (
      id TEXT PRIMARY KEY, source TEXT, date DATE, account TEXT, amount REAL,
      scheduled INTEGER DEFAULT 0, superseded_by TEXT, metadata TEXT
    )`);
    db.exec(`CREATE TABLE account_balances (
      id TEXT, source TEXT, budget_id TEXT, account_id TEXT, account TEXT, type TEXT, balance REAL
    )`);
    return db;
  }

  function tx(db, id, budget, account, date, amount) {
    db.prepare(`INSERT INTO financial_transactions VALUES (?, 'ynab-api/p', ?, 'Visa', ?, 0, NULL, ?)`)
      .run(id, date, amount, JSON.stringify({ budget_id: budget, account_id: account }));
  }

  function debt(db, modifier) {
    return db.prepare(buildQuery('finance', 'Debt', modifier)).raw().all()
      .map(([month, value]) => [month, Math.round(value)]);
  }

  test('each month-end balance is today\'s with later transactions undone', () => {
    const db = debtDb();
    db.prepare(`INSERT INTO account_balances VALUES ('b1:visa', 'ynab-api/p', 'b1', 'visa', 'Visa', 'creditCard', -1500)`).run();
    tx(db, 't0', 'b1', 'visa', daysAgo(400), -1000);
    tx(db, 't1', 'b1', 'visa', `${monthEnd(0).slice(0, 7)}-01`, -500);
    const rows = debt(db, '-2 months');
    expect(rows.at(-1)[1]).toBe(1500);
    expect(rows.at(-2)[1]).toBe(1000);
  });

  test('an account of the same name in another budget is not mixed in', () => {
    const db = debtDb();
    db.prepare(`INSERT INTO account_balances VALUES ('b1:visa', 'ynab-api/p', 'b1', 'visa', 'Visa', 'creditCard', -1500)`).run();
    tx(db, 't0', 'b1', 'visa', daysAgo(400), -1500);
    tx(db, 'other', 'b2', 'visa2', `${monthEnd(0).slice(0, 7)}-01`, -9999);
    expect(debt(db, '-2 months').every(([, v]) => v === 1500)).toBe(true);
  });

  test('months older than the stored history are left out, not guessed', () => {
    const db = debtDb();
    db.prepare(`INSERT INTO account_balances VALUES ('b1:visa', 'ynab-api/p', 'b1', 'visa', 'Visa', 'creditCard', -100)`).run();
    tx(db, 't0', 'b1', 'visa', daysAgo(45), -100);
    const months = debt(db, '-5 years').map(r => r[0]);
    expect(months.length).toBeLessThanOrEqual(3);
    expect(months.at(-1)).toBe(monthEnd(0).slice(0, 7));
  });

  test('windows longer than two years reach back as far as history allows', () => {
    const db = debtDb();
    db.prepare(`INSERT INTO account_balances VALUES ('b1:visa', 'ynab-api/p', 'b1', 'visa', 'Visa', 'creditCard', -100)`).run();
    tx(db, 't0', 'b1', 'visa', daysAgo(4 * 365), -100);
    expect(debt(db, '-3 years').length).toBeGreaterThanOrEqual(36);
  });
});
