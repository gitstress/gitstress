/**
 * Supabase and Mongoose: tables and indexes from the repository, and queries that no index serves. Most cases are
 * look-alikes that real projects contain and that must stay silent.
 */
import assert from 'assert';
import { loadPostgres } from '../src/truth/pglite';
import { proveIndexes } from '../src/truth/prove';
import { scanFiles } from '../src/truth/scan';

type F = Record<string, string>;
let cases = 0;
const scan = (f: F) => scanFiles('t', Object.entries(f).map(([path, content]) => ({ path, content })));
function expect(name: string, f: F, rule: string, at: string[], severity?: string) {
  cases++; const hits = scan(f).findings.filter(x => x.ruleId === rule);
  assert.deepStrictEqual(hits.map(x => `${x.file.split('/').pop()}:${x.line}`), at, name);
  if (severity) assert.strictEqual(hits[0].severity, severity, name);
  return hits;
}

/* ---- Supabase */
const SQL = `-- create table fake (id int);
create type public.mood as enum ('a', 'b');
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  slug text not null,
  code text unique,
  zip varchar(10), feeling mood, paid boolean default false,
  size text check (size in ('s', 'm')),
  amount numeric(10, 2),
  constraint one_per_zip unique (zip, slug)
);
`;
const CLIENT = "import { createClient } from '@supabase/supabase-js';\nexport const supabase = createClient(a, b);\n";
const route = (q: string) => `import { supabase } from '@/lib/db';\nexport async function GET(req: Request) {\n  ${q}\n}\n`;
const sb = (q: string, more = '', files: F = {}): F => ({ 'supabase/migrations/20240101_a.sql': SQL + more, 'lib/db.ts': CLIENT, 'app/api/o/route.ts': route(q), ...files });
const S = 'supabase/unindexed-filter', q = (f: string) => `const { data } = await supabase.from('orders').select('*')${f};`;

const [f] = expect('a column without an index', sb(q(".eq('slug', slug)")), S, ['route.ts:3'], 'high');
assert.strictEqual(f.fix.code, 'create index on public.orders (slug);');
assert.deepStrictEqual(f.query, { table: 'orders', columns: ['slug'], schema: 'supabase/migrations/20240101_a.sql', dialect: 'postgresql' });
expect('a foreign key, which PostgreSQL does not index', sb(q(".eq('user_id', id)")), S, ['route.ts:3']);
expect('over several lines, at the line of the filter', sb("const { data } = await supabase\n    .from('orders')\n    .select('id, slug')\n    .eq('slug', slug) // the slug\n    .order('id')\n    .limit(1)\n    .maybeSingle();"), S, ['route.ts:6']);
expect('the client in brackets', sb("const { data } = await (await createClient()).from('orders').select().in('slug', slugs);"), S, ['route.ts:3']);
expect('the name of the table in a constant', sb("const { data } = await supabase.from(TABLE).select().eq('slug', s);", '', { 'app/api/o/route.ts': "const TABLE = 'orders';\n" + route("const { data } = await supabase.from(TABLE).select().eq('slug', s);") }), S, ['route.ts:4']);
expect('match()', sb(q('.match({ slug: s, amount: n })')), S, ['route.ts:3']);
expect('update and delete search too', sb("await supabase.from('orders').update({ paid: true }).eq('slug', s);"), S, ['route.ts:3']);
expect('Python', { 'supabase/migrations/20240101_a.sql': SQL, 'app/main.py': 'from supabase import create_client\n@app.get("/o")\ndef read(slug: str):\n    return supabase.table("orders").select("*").eq("slug", slug).execute()\n' }, S, ['main.py:4'], 'high');
expect('a function outside of a request', { ...sb(''), 'lib/orders.ts': "import { supabase } from './db';\nexport const load = async (s: string) => await supabase.from('orders').select().eq('slug', s);\n" }, S, ['orders.ts:2'], 'medium');

for (const [why, text] of [['the primary key', ".eq('id', id)"], ['unique', ".eq('code', c)"], ['the first column of a unique constraint', ".eq('zip', z)"], ['one of two has an index', ".eq('slug', s).eq('id', id)"], ['or', ".or('slug.eq.1,zip.eq.2')"], ['ilike only', ".ilike('slug', x)"], ['a flag', ".eq('paid', p)"], ['an enum', ".eq('feeling', x)"], ['a check with a list', ".eq('size', x)"],
  ['a fixed word', ".eq('slug', 'home')"], ['a joined table', ".eq('users.name', n)"], ['inside JSON', ".eq('slug->>a', n)"], ['text search', ".textSearch('slug', x)"], ['a column we do not know', ".eq('other', x)"], ['a column in a variable', '.eq(column, x)'], ['a filter in a variable', ".filter('slug', op, x)"], ['no filter', ".order('slug')"]])
  expect(why, sb(q(text)), S, []);
for (const [why, more] of [['an index', 'create index on orders (slug);'], ['an index with a name, a schema and a method', 'CREATE INDEX IF NOT EXISTS "orders_slug_idx" ON "public"."orders" USING btree ("slug" text_pattern_ops DESC, id);'], ['an index for some of the rows', 'create index x on public.orders (slug) where paid = false;'], ['a key added later', 'alter table only public.orders add constraint k unique (slug);'],
  ['the owner rule has an index', "create index on orders (user_id);\ncreate policy \"own\" on public.orders for select using ((select auth.uid()) = user_id);"], ['the same rule the other way round', "create index on orders (user_id);\ncreate policy own on orders using (user_id = auth.uid());"],
  ['a view with that name', 'create view orders as select 1;'], ['an index made in a loop', "do $$ begin foreach c in array array['slug'] loop execute format('create index on orders (%I)', c); end loop; end $$;"]])
  expect(why, sb(q(".eq('slug', slug)"), more), S, []);
expect('the owner rule without an index does not help', sb(q(".eq('slug', slug)"), 'create policy own on orders using (user_id = auth.uid());'), S, ['route.ts:3']);
expect('lower(slug) does not serve slug', sb(q(".eq('slug', slug)"), 'create index on orders (lower(slug));'), S, ['route.ts:3']);
expect('a table that got another name', sb(q(".eq('slug', slug)").replace('orders', 'sales'), 'alter table orders rename to sales;'), S, ['route.ts:3']);
expect('a column that got another name keeps its index', sb(q(".eq('path', slug)"), 'create index on orders (slug); alter table orders rename column slug to path;'), S, []);
expect('a column added later', sb(q(".eq('email', e)"), 'alter table orders add column email text, add column if not exists b int unique;'), S, ['route.ts:3']);
expect('a unique column added later', sb(q(".eq('b', e)"), 'alter table orders add column email text, add column if not exists b int unique;'), S, []);
expect('conditions that come later', sb("let query = supabase.from('orders').select().eq('slug', s);\n  if (id) query = query.eq('id', id);\n  const { data } = await query;"), S, []);
expect('handed to a function that may add some', sb("const { data } = await onlyMine(supabase.from('orders').select().eq('slug', s));"), S, []);
expect('a list of queries', sb("const [a] = await Promise.all([supabase.from('orders').select().eq('slug', s)]);"), S, ['route.ts:3']);
expect('Array.from and storage', sb("const a = Array.from('orders').find(x => x); await supabase.storage.from('orders').list('slug');"), S, []);
expect('without Supabase', { ...sb(q(".eq('slug', slug)")), 'lib/db.ts': 'export const supabase = other();' }, S, []);

{ // what the report says about tables that nobody creates
  cases++;
  const lost = scan(sb("await supabase.from('users').select().eq('a', b); await supabase.from('users').select().eq('id', b); await supabase.from('orders').select().eq('id', b);"));
  assert.deepStrictEqual([lost.coverage.unknownTables, lost.coverage.unreadLibraries, lost.coverage.databaseUnchecked], [['users'], ['Supabase'], true]);
  const known = scan(sb(q(".eq('id', id)")));
  assert.deepStrictEqual([known.coverage.schemas, known.coverage.unreadLibraries, known.coverage.databaseUnchecked, known.coverage.unknownTables], [['Supabase'], [], false, undefined]);
  assert.ok(known.coverage.rulesApplied.includes(S));
}
const LOOP = 'js/sequential-db-await-in-loop';
expect('one query per item', sb("for (const o of items) {\n    await supabase.from('orders').update({ paid: true }).eq('id', o.id);\n  }"), LOOP, ['route.ts:4'], 'medium');
expect('a function of the database per item', sb("for (const o of items) {\n    await supabase.rpc('pay', { id: o.id });\n  }"), LOOP, ['route.ts:4']);
expect('the same query each time', sb("for (const o of items) {\n    await supabase.from('orders').select().eq('id', id);\n  }"), LOOP, []);

/* ---- Mongoose */
const MODEL = `import mongoose, { Schema } from 'mongoose';
const orderSchema = new Schema<IOrder>({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  slug: String,
  code: { type: String, unique: true },
  email: { type: String, index: true },
  status: { type: String, enum: ['a', 'b'] },
  paid: Boolean,
  address: { city: String }
}, { timestamps: true });
orderSchema.index({ zip: 1, createdAt: -1 });
export const Order = mongoose.models.Order || mongoose.model<IOrder>('Order', orderSchema);
`;
const M = 'mongoose/unindexed-filter';
const mg = (body: string, model = MODEL, files: F = {}): F => ({ 'src/models/order.ts': model, 'src/app.ts': `import { Order } from './models/order';\napp.get('/o', async (req, res) => {\n  ${body}\n});\n`, ...files });
const [g] = expect('a reference gets no index', mg('res.json(await Order.find({ user: req.user.id }));'), M, ['app.ts:3'], 'high');
assert.strictEqual(g.fix.code, 'schema.index({ user: 1 });'); assert.ok(g.check!.includes('COLLSCAN')); assert.strictEqual(g.query!.dialect, 'mongodb');
expect('two fields', mg("await Order.findOne({ slug: req.query.slug, createdAt: { $gte: since } });"), M, ['app.ts:3']);
expect('an aggregation', mg("await Order.aggregate([{ $match: { slug } }, { $group: { _id: '$user' } }]);"), M, ['app.ts:3']);
expect('mongoose.Schema without new, and require', { 'src/user.js': "const mongoose = require('mongoose');\nconst userSchema = mongoose.Schema({ name: String });\nuserSchema.plugin(toJSON);\nconst User = mongoose.model('User', userSchema);\nmodule.exports = User;\n", 'src/svc.js': "const User = require('./user');\nconst by = async name => User.findOne({ name });\n" }, M, ['svc.js:2'], 'medium');
for (const [why, body] of [['unique', 'await Order.findOne({ code });'], ['index: true', 'await Order.findOne({ email });'], ['_id', 'await Order.find({ _id: { $in: ids }, slug });'], ['an enum', 'await Order.find({ status });'], ['a flag', 'await Order.find({ paid });'], ['$or', 'await Order.find({ $or: [{ slug }, { user }] });'], ['a pattern', 'await Order.find({ slug: /x/ });'], ['$ne', 'await Order.find({ slug: { $ne: x } });'],
  ['a nested field', "await Order.find({ 'address.city': c });"], ['a field we do not know', 'await Order.find({ other: c });'], ['a spread', 'await Order.find({ ...filter, slug });'], ['a fixed word', "await Order.find({ slug: 'home' });"], ['more conditions in the chain', "await Order.find({ slug }).where('_id').equals(id);"], ['a list, not the model', 'orders.find({ slug });'], ['everything', 'await Order.find({});']])
  expect(why, mg(body), M, []);
const slug = 'await Order.find({ slug });';
for (const [why, model] of [['an index of the schema', MODEL.replace('zip: 1', 'slug: 1')], ['a spread in the schema', MODEL.replace('slug: String,', 'slug: String, ...base,')], ['a plugin that may do anything', MODEL.replace('orderSchema.index(', 'orderSchema.plugin(tenants);\norderSchema.index(')], ['a function that gets the schema', MODEL.replace('orderSchema.index(', 'isolate(orderSchema);\norderSchema.index(')],
  ['a helper that adds an index', MODEL.replace('orderSchema.index({ zip: 1, createdAt: -1 })', 'tenantIndex(orderSchema, { slug: 1 })')], ['a hook that adds a condition', MODEL.replace('orderSchema.index(', 'orderSchema.pre(/^find/, function () { this.where({ tenant: t() }); });\norderSchema.index(')]])
  expect(why, mg(slug, model), M, []);
expect('the plain case behind these', mg(slug), M, ['app.ts:3']);
expect('an index made by a migration', mg(slug, MODEL, { 'migrations/1.js': "db.collection('orders').createIndex({ slug: 1 });" }), M, []);
expect('two models with one name', mg(slug, MODEL, { 'src/other/order.ts': MODEL.replace('slug: String', 'slug: { type: String, index: true }') }), M, []);
expect('one query per item', mg('for (const id of ids) {\n    await Order.findById(id);\n  }'), LOOP, ['app.ts:4']);
{ cases++; const c = scan(mg(slug)).coverage; assert.deepStrictEqual([c.schemas, c.unreadLibraries, c.databaseUnchecked], [['Mongoose'], [], false]); }

{ // PostgreSQL itself agrees, with the roles, rules and users that only Supabase has
  cases++;
  const files = sb(q(".eq('user_id', id)"), 'alter table orders enable row level security;\ncreate policy own on orders for select to authenticated using (slug = auth.email() or exists (select 1 from auth.users u where u.id = orders.id));');
  const r = await proveIndexes(Object.entries(files).map(([path, content]) => ({ path, content })), scan(files).findings, (await loadPostgres())!, { rows: 5000 });
  assert.deepStrictEqual(r.proofs.map(p => [p.verdict, p.finding.query!.columns]), [['confirmed', ['user_id']]], JSON.stringify(r));
  assert.strictEqual(r.migrations[0].failed, 0);
}

console.log(`\x1b[32m✔ Supabase and Mongoose (${cases} cases)\x1b[0m`);
