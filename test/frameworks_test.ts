/**
 * Spring, Laravel, ASP.NET Core with Entity Framework, Rails, GORM and TypeORM: what must be found, and look-alikes
 * that must stay silent. The first part checks the prover itself: strings, classes, call targets and witness paths.
 */
import assert from 'assert';
import { readWorlds } from '../src/truth/frameworks';
import { lex } from '../src/truth/program';
import { scanFiles } from '../src/truth/scan';
import { makeSourceFile } from '../src/truth/source';

type F = Record<string, string>;
const files = (f: F) => Object.entries(f).map(([path, content]) => ({ path, content }));
let cases = 0;
function expect(name: string, f: F, rule: string, at: string[], severity?: string) {
  cases++;
  const got = scanFiles('t', files(f)).findings.filter(x => x.ruleId === rule);
  assert.deepStrictEqual(got.map(x => `${x.file.split('/').pop()}:${x.line}`).sort(), at.sort(), name);
  if (severity) for (const x of got) assert.strictEqual(x.severity, severity, `${name}: severity`);
  for (const x of got) for (const s of x.trace ?? []) assert.ok(f[s.file] !== undefined && s.line >= 1 && s.line <= f[s.file].split('\n').length, `${name}: every step of the proof exists`);
  return got;
}

/* ---- strings and comments keep their places */
for (const [lang, src] of [['java', 'a("x{") /* } */ + \'"\'; // {\nb'], ['cs', 'a(@"c:\\"); b("""{""") // {'], ['php', '<?php $a = \'{\'; # {\n$b = <<<EOT\n{ $x }\nEOT;\n#[A] $c'], ['rb', 'a = "{" # {\nb = <<~SQL\n  do {\nSQL\nc']] as const) {
  cases++; const { code, bare } = lex(src, lang);
  assert.strictEqual(code.length, src.length); assert.strictEqual(bare.length, src.length); assert.ok(!bare.includes('{'), `${lang}: ${bare}`); assert.strictEqual(bare.split('\n').length, src.split('\n').length);
}

/* ---- Spring */
const ENTITY = `import jakarta.persistence.*;\n@Entity\n@Table(name = "orders", indexes = {@Index(columnList = "customer_id, status")})\npublic class Order {\n  @Id private Long id;\n  @Column(name = "customer_id") private Long customerId;\n  private String reference;\n  private boolean paid;\n  @OneToMany(mappedBy = "order") private List<Item> items;\n  public List<Item> getItems() { return items; }\n}`;
const ITEM = '@Entity public class Item { @Id private Long id; }';
const REPO = 'public interface OrderRepository extends JpaRepository<Order, Long> {\n  List<Order> findByCustomerId(Long c);\n  Order findByReference(String r);\n  Order findByPaid(boolean p);\n  List<Order> findByReferenceContaining(String r);\n  Order findByReferenceOrCustomerId(String r, Long c);\n}';
const CONTROLLER = '@RestController\n@RequestMapping("/orders")\npublic class OrderController {\n  private final OrderService orderService;\n  public OrderController(OrderService s) { this.orderService = s; }\n  @GetMapping("/{ref}")\n  public Order one(@PathVariable String ref) { return orderService.load(ref); }\n  @PostMapping("/many")\n  public void many(@RequestBody List<Long> ids) { orderService.many(ids); }\n}';
const SERVICE = '@Service\npublic class OrderServiceImpl implements OrderService {\n  private final OrderRepository repo;\n  private final Pricing pricing;\n  public Order load(String ref) { repo.findByPaid(true); repo.findByReferenceContaining(ref); repo.findByReferenceOrCustomerId(ref, 1L); repo.findByCustomerId(1L); return repo.findByReference(ref); }\n  public void many(List<Long> ids) {\n    for (Long id : ids) {\n      pricing.price(id);\n    }\n  }\n}';
const PRICING = 'public class Pricing {\n  private OrderRepository repo;\n  void price(Long orderId) {\n    long key = orderId + 0;\n    lookup(key);\n  }\n  private void lookup(long k) {\n    repo.findById(k);\n  }\n}';
const SPRING: F = { 'src/Order.java': ENTITY, 'src/Item.java': ITEM, 'src/OrderRepository.java': REPO, 'src/OrderController.java': CONTROLLER, 'src/OrderService.java': 'public interface OrderService { Order load(String ref); void many(List<Long> ids); }', 'src/OrderServiceImpl.java': SERVICE, 'src/Pricing.java': PRICING, 'src/main/resources/application.yml': 'spring:\n  jpa:\n    hibernate:\n      ddl-auto: update\n' };
{
  cases++;
  const [w] = readWorlds(files(SPRING).map(f => makeSourceFile(f.path, f.content)));
  assert.deepStrictEqual(w.entries.map(e => e.address).sort(), ['GET /orders/{ref}', 'POST /orders/many']);
  const lookup = w.program.cls('Pricing')!.methods.find(m => m.name === 'lookup')!;
  assert.deepStrictEqual(w.program.witness(lookup)!.steps.map(s => s.label), ['OrderController.many', 'OrderServiceImpl.many', 'Pricing.price', 'Pricing.lookup'], 'the way through an interface and three files');
}
const [hit] = expect('the item goes through two calls and a local variable', SPRING, 'spring/query-in-loop', ['OrderServiceImpl.java:8'], 'medium');
assert.deepStrictEqual(hit.trace!.map(s => `${s.file.split('/').pop()}:${s.line}`), ['OrderController.java:9', 'OrderServiceImpl.java:6', 'OrderServiceImpl.java:7', 'OrderServiceImpl.java:8', 'Pricing.java:5', 'Pricing.java:8']);
assert.match(hit.facts.join(), /`POST \/orders\/many`/);
expect('only the column without an index', SPRING, 'jpa/unindexed-filter', ['OrderRepository.java:3'], 'high');
expect('the real table was never seen: silence', { ...SPRING, 'src/main/resources/application.yml': '' }, 'jpa/unindexed-filter', []);
expect('an index inside CREATE TABLE counts', { ...SPRING, 'src/main/resources/application.yml': '', 'scripts/sql/db.sql': 'CREATE TABLE `orders` (\n `id` bigint, `reference` varchar(500), `customer_id` bigint,\n PRIMARY KEY (`id`), KEY `ix_ref` (`reference`(191))\n);' }, 'jpa/unindexed-filter', []);
expect('the table is there, the index is not', { ...SPRING, 'src/main/resources/application.yml': '', 'scripts/sql/db.sql': 'CREATE TABLE orders (id bigint PRIMARY KEY, reference varchar(500), customer_id bigint);' }, 'jpa/unindexed-filter', ['OrderRepository.java:3']);
const without = (from: string, to: string) => ({ ...SPRING, 'src/OrderServiceImpl.java': SERVICE.replace(from, to) });
expect('two implementations: the target is not certain', { ...SPRING, 'src/Other.java': 'public class Other implements OrderService { public Order load(String r) { return null; } public void many(List<Long> ids) {} }' }, 'jpa/unindexed-filter', ['OrderRepository.java:3'], 'medium');
expect('a loop that stops early', without('pricing.price(id);', 'pricing.price(id); break;'), 'spring/query-in-loop', []);
expect('the item is not handed on', without('pricing.price(id);', 'pricing.price(7L);'), 'spring/query-in-loop', []);
expect('a list of a fixed size', without('for (Long id : ids)', 'for (Long id : List.of(1L, 2L))'), 'spring/query-in-loop', []);
expect('the loader of a cache', { ...SPRING, 'src/Pricing.java': PRICING.replace('repo.findById(k);', 'cache.getAndPut(k,\n      () -> repo.findById(k));') }, 'spring/query-in-loop', []);
expect('a cached method', { ...SPRING, 'src/Pricing.java': PRICING.replace('  void price', '  @Cacheable("p")\n  void price') }, 'spring/query-in-loop', []);
const LAZY = SERVICE.replace('pricing.price(id);', '').replace('for (Long id : ids)', 'List<Order> all = repo.findAll();\n    for (Order o : all)').replace('{\n      \n', '{\n      o.getItems().size();\n');
expect('a lazy relation in a loop', { ...SPRING, 'src/OrderServiceImpl.java': LAZY }, 'jpa/lazy-load-in-loop', ['OrderServiceImpl.java:9']);
expect('fetched together', { ...SPRING, 'src/OrderServiceImpl.java': LAZY, 'src/X.java': 'interface X { @Query("select o from Order o join fetch o.items") List<Order> all(); }' }, 'jpa/lazy-load-in-loop', []);
expect('RestTemplate waits for ever', { 'src/A.java': 'public class A {\n  void a() { RestTemplate r = new RestTemplate(); }\n}' }, 'spring/http-client-no-timeout', ['A.java:2']);
expect('RestTemplate with a time limit', { 'src/A.java': 'public class A {\n  void a() { var f = new SimpleClientHttpRequestFactory(); f.setReadTimeout(5); RestTemplate r = new RestTemplate(); r.setRequestFactory(f); }\n}' }, 'spring/http-client-no-timeout', []);

expect('like, and a flag', { ...SPRING, 'src/OrderRepository.java': REPO.replace('findByReferenceContaining', 'findByReferenceLikeAndPaid').replace('  Order findByReference(String r);\n', ''), 'src/OrderServiceImpl.java': SERVICE.replace('findByReferenceContaining', 'findByReferenceLikeAndPaid').replace('return repo.findByReference(ref)', 'return null') }, 'jpa/unindexed-filter', []);
expect('nobody waits for another thread', without('pricing.price(id);', 'pricing.price(id); }\n    executor.submit(() -> { x(); });\n    for (Long z : ids) {'), 'spring/query-in-loop', ['OrderServiceImpl.java:8'], 'medium');
expect('handed to another thread', { ...SPRING, 'src/OrderServiceImpl.java': SERVICE.replace('for (Long id : ids) {', 'executor.submit(() -> { for (Long id : ids) {').replace('pricing.price(id);\n    }', 'pricing.price(id);\n    } });') }, 'spring/query-in-loop', ['OrderServiceImpl.java:8'], 'low');

/* ---- Laravel */
const MIGRATION = "<?php\nreturn new class extends Migration {\n  public function up() {\n    Schema::create('orders', function (Blueprint $table) {\n      $table->id();\n      $table->string('reference');\n      $table->string('code')->unique();\n      $table->foreignId('customer_id')->constrained();\n      $table->string('status');\n      $table->softDeletes();\n      $table->string('zip');\n      $table->index(['deleted_at', 'zip']);\n    });\n  }\n  public function down() { Schema::dropIfExists('orders'); }\n};";
const ORDER = "<?php\nnamespace App\\Models;\nclass Order extends Model {\n  use HasFactory, SoftDeletes;\n  public function customer() { return $this->belongsTo(Customer::class); }\n}";
const LC = (body: string) => `<?php\nnamespace App\\Http\\Controllers;\nclass OrderController extends Controller {\n  public function index(Request $request) {\n${body}\n  }\n}`;
const lar = (body: string, more: F = {}): F => ({ 'database/migrations/2024_01_01_000000_create_orders.php': MIGRATION, 'app/Models/Order.php': ORDER, 'app/Models/Customer.php': '<?php\nclass Customer extends Model {}', 'routes/web.php': "<?php\nRoute::get('/orders', [OrderController::class, 'index']);", 'app/Http/Controllers/OrderController.php': LC(body), ...more });
expect('a space after the colons', lar("    return Order:: where('reference', $request->ref)->first();"), 'laravel/unindexed-filter', ['OrderController.php:5'], 'high');
{ // PHP allows class names in small letters
  const small = (body: string) => lar(body, { 'app/Models/Order.php': ORDER.replace('class Order ', 'class order ') });
  expect('a model in small letters', small("    $sum = order::where('reference', $request->ref)->sum('total');"), 'laravel/unindexed-filter', ['OrderController.php:5'], 'high');
  expect('a model in small letters, with an index', small("    return order::where('code', 1)->first();"), 'laravel/unindexed-filter', []);
  expect('a variable with the name of a model', small("    return $order::where('reference', 1)->first();"), 'laravel/unindexed-filter', []);
  expect('another class in small letters is no query', small("    return basket::where('reference', 1)->first();"), 'laravel/unindexed-filter', []);
}
for (const [why, q] of [['filtered by PHP after all()', "all()->where('reference', $request->ref)->count()"], ['filtered by PHP after get()', "where('code', 1)->get()->where('reference', $request->ref)"], ['a fixed word', "where('reference', 'company')->get()"], ['more than a fixed number', "where('reference', '>', 0)->get()"]])
  expect(why, lar(`    return Order::${q};`), 'laravel/unindexed-filter', []);
expect('more than a value', lar("    return Order::where('reference', '>', $request->ref)->get()->count();"), 'laravel/unindexed-filter', ['OrderController.php:5']);
// the command to check it is in the words of the database
for (const [env, start, sign] of [['mysql', 'EXPLAIN SELECT * FROM `orders` WHERE `reference` = ?;', 'type "ALL"'], ['pgsql', 'EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM "orders" WHERE "reference" = $1;', '"Seq Scan"']]) {
  const [f] = expect(`the command for ${env}`, lar("    return Order::where('reference', 1)->first();", { '.env.example': `DB_CONNECTION=${env}` }), 'laravel/unindexed-filter', ['OrderController.php:5']);
  assert.ok(f.check!.startsWith(start) && f.check!.includes(sign), f.check);
}
expect('Eloquent without an index', lar("    return Order::where('reference', $request->ref)->first();"), 'laravel/unindexed-filter', ['OrderController.php:5'], 'high');
for (const [why, q] of [['unique', "where('code', 1)"], ['a foreign key, where MySQL makes an index', "where('customer_id', 1)"], ['the index behind deleted_at', "where('zip', 1)"], ['status alone', "where('status', 'x')"], ['a scope we do not know', "recent()->where('reference', 1)"], ['like', "where('reference', 'like', 'x')"], ['or', "where('reference', 1)->orWhere('zip', 1)"], ['one of two has an index', "where('reference', 1)->where('code', 2)"]]) expect(why, lar(`    return Order::${q}->first();`), 'laravel/unindexed-filter', []);
for (const [why, up] of [['a list of indexes', "foreach ([['orders', ['reference'], 'ix']] as [$t, $cols, $n]) { $l = implode(',', $cols); DB::statement(\"CREATE INDEX {$n} ON {$t} ({$l})\"); }"], ['variables in the builder', "foreach (['reference'] as $c) { Schema::table('orders', function (Blueprint $table) use ($c) { $table->index($c); }); }"], ['SQL', "DB::statement('CREATE INDEX ix ON orders (reference, status)');"]]) expect(`an index from ${why}`, lar("    return Order::where('reference', 1)->first();", { 'database/migrations/2025_01_01_000000_add.php': `<?php\nreturn new class extends Migration {\n  public function up() { ${up} }\n  public function down() {}\n};` }), 'laravel/unindexed-filter', []);
expect('an index of something else', lar("    return Order::where('reference', 1)->first();", { 'database/migrations/2025_01_01_000000_add.php': "<?php\nreturn new class extends Migration {\n  public function up() { DB::statement('CREATE INDEX ix ON orders (status, reference)'); }\n};" }), 'laravel/unindexed-filter', ['OrderController.php:5']);
expect('a relation loaded per item', lar('    $orders = Order::all();\n    foreach ($orders as $order) {\n      echo $order->customer->name;\n    }'), 'laravel/lazy-load-in-loop', ['OrderController.php:7'], 'medium');
const CHAIN = (more: string) => `    return Order::query()\n      ${more}\n      ->get()\n      ->map(function ($order) {\n        return $order->customer->name;\n      });`;
expect('a relation loaded per item, in one chain', lar(CHAIN("->where('status', 'x')")), 'laravel/lazy-load-in-loop', ['OrderController.php:9'], 'medium');
for (const more of ["->with('customer')", "->with(['customer', 'x'])", "->with('customer:id,name')", '->limit(5)']) expect(`${more} in one chain`, lar(CHAIN(more)), 'laravel/lazy-load-in-loop', []);
expect('loaded together', lar("    $orders = Order::with('customer')->get();\n    foreach ($orders as $order) {\n      echo $order->customer->name;\n    }"), 'laravel/lazy-load-in-loop', []);
expect('loaded afterwards', lar("    $orders = Order::all();\n    $orders->load('customer');\n    foreach ($orders as $order) {\n      echo $order->customer->name;\n    }"), 'laravel/lazy-load-in-loop', []);
expect('a query for each item', lar('    foreach ($request->ids as $id) {\n      $x[] = Order::find($id);\n    }'), 'laravel/query-in-loop', ['OrderController.php:6'], 'medium');
{
  const [f] = expect('a chain over several lines', lar('    return $request->ids\n      ->filter()\n      ->map(function ($id) {\n        return Order::find($id);\n      });'), 'laravel/query-in-loop', ['OrderController.php:8']);
  assert.ok(f.trace!.some(s => s.label === 'for each $id of $request->ids->filter()'), f.trace!.map(s => s.label).join());
}
expect('a fixed list over several lines', lar("    return collect(['a', 'b'])\n      ->chunk(2)\n      ->map(function ($id) {\n        return Order::find($id);\n      });"), 'laravel/query-in-loop', []);
expect('chunks', lar('    foreach (array_chunk($ids, 100) as $part) {\n      $x[] = Order::whereIn(\'id\', $part)->get();\n    }'), 'laravel/query-in-loop', []);
expect('a method of the project called get', lar('    foreach ($request->names as $name) {\n      Order::get($name);\n    }', { 'app/Models/Order.php': ORDER.replace('use HasFactory', 'public static function get(string $n) { return $n; }\n  use HasFactory') }), 'laravel/query-in-loop', []);
expect('curl waits for ever', { 'app/A.php': '<?php\nclass A {\n  function a() { $c = curl_init(\'x\'); return curl_exec($c); }\n}' }, 'php/http-client-no-timeout', ['A.php:3']);
expect('curl with a time limit', { 'app/A.php': '<?php\nclass A {\n  function a() { $c = curl_init(\'x\'); curl_setopt($c, CURLOPT_TIMEOUT, 5); return curl_exec($c); }\n}' }, 'php/http-client-no-timeout', []);

expect('the primary key at the end', lar("    return Order::where('reference', 1)->find($request->id);"), 'laravel/unindexed-filter', []);
expect('computed for a cache', lar("    return Cache::remember('x', 60, function () use ($request) {\n      return Order::where('reference', $request->ref)->first();\n    });"), 'laravel/unindexed-filter', []);
expect('after a cache', lar("    $a = Cache::remember('x', 60, function () { return 1; });\n    return Order::where('reference', $request->ref)->first();"), 'laravel/unindexed-filter', ['OrderController.php:6'], 'high');

/* ---- ASP.NET Core and Entity Framework */
const SNAP = 'partial class ShopModelSnapshot : ModelSnapshot {\n  protected override void BuildModel(ModelBuilder modelBuilder) {\n    modelBuilder.Entity("Shop.Order", b => {\n      b.Property<int>("Id");\n      b.Property<string>("Reference");\n      b.Property<string>("Code");\n      b.Property<bool>("Paid");\n      b.HasKey("Id");\n      b.HasIndex("Code");\n      b.ToTable("Orders");\n    });\n  }\n}';
const CSC = (body: string) => `using Microsoft.AspNetCore.Mvc;\nusing Microsoft.EntityFrameworkCore;\n[ApiController]\n[Route("api/[controller]")]\npublic class OrdersController : ControllerBase {\n  private readonly ShopContext _db;\n  private readonly IMail _mail;\n  [HttpGet("{r}")]\n  public async Task<IActionResult> Get(string r, List<int> ids) {\n${body}\n  }\n}`;
const cs = (body: string, more: F = {}): F => ({ 'Shop/ShopContext.cs': 'public class ShopContext : DbContext { public DbSet<Order> Orders { get; set; } }', 'Shop/Order.cs': 'public class Order { public int Id { get; set; } public string Reference { get; set; } }', 'Shop/Migrations/ShopModelSnapshot.cs': SNAP, 'Shop/OrdersController.cs': CSC(body), ...more });
expect('LINQ without an index', cs('    return Ok(await _db.Orders.AsNoTracking().FirstOrDefaultAsync(x => x.Reference == r));'), 'efcore/unindexed-filter', ['OrdersController.cs:10'], 'high');
for (const [why, q] of [['an index', 'Where(x => x.Code == r).ToListAsync()'], ['or', 'Where(x => x.Reference == r || x.Id == 1).ToListAsync()'], ['a function on the column', 'Where(x => x.Reference.ToLower() == r).ToListAsync()'], ['a bool alone', 'Where(x => x.Paid == true).ToListAsync()'], ['one of two has an index', 'Where(x => x.Reference == r && x.Code == r).ToListAsync()'], ['a method we do not know', 'ForUser(1).Where(x => x.Reference == r).ToListAsync()']]) expect(why, cs(`    return Ok(await _db.Orders.${q});`), 'efcore/unindexed-filter', []);
expect('a query for each item', cs('    foreach (var id in ids) {\n      var o = await _db.Orders.FirstAsync(x => x.Id == id);\n    }\n    return Ok();'), 'efcore/query-in-loop', ['OrdersController.cs:11'], 'medium');
expect('chunks', cs('    foreach (var part in ids.Chunk(100)) {\n      var o = await _db.Orders.Where(x => part.Contains(x.Id)).ToListAsync();\n    }\n    return Ok();'), 'efcore/query-in-loop', []);
expect('blocking on an async call', cs('    var o = _db.Orders.FirstAsync(x => x.Id == 1).Result;\n    return Ok(o);'), 'dotnet/sync-over-async', ['OrdersController.cs:10'], 'medium');
expect('await', cs('    var o = await _db.Orders.FirstAsync(x => x.Id == 1);\n    return Ok(o);'), 'dotnet/sync-over-async', []);
expect('a client for each request', cs('    var c = new HttpClient();\n    return Ok(await c.GetStringAsync("x"));'), 'dotnet/http-client-per-request', ['OrdersController.cs:10'], 'high');
expect('no request leads here', { 'Shop/Job.cs': 'public class Job { public void Run() { var c = new HttpClient(); } }' }, 'dotnet/http-client-per-request', []);

expect('each item is handed to a job', cs('    foreach (var id in ids) {\n      BackgroundJob.Enqueue(() => Work(id));\n    }\n    return Ok();\n  }\n  public void Work(int x) {\n    var o = _db.Orders.Find(x);'), 'efcore/query-in-loop', []);
expect('each item is looked up', cs('    foreach (var id in ids) {\n      Work(id);\n    }\n    return Ok();\n  }\n  public void Work(int x) {\n    var o = _db.Orders.Find(x);'), 'efcore/query-in-loop', ['OrdersController.cs:11'], 'medium');
expect('handed to a job', cs('    BackgroundJob.Enqueue(() => Work(ids));\n    return Ok();\n  }\n  private void Work(List<int> ids) {\n    var o = _db.Orders.FirstAsync(x => x.Id == 1).Result;'), 'dotnet/sync-over-async', []);

/* ---- Rails */
const SCHEMA = 'ActiveRecord::Schema[7.1].define(version: 1) do\n  create_table "orders", force: :cascade do |t|\n    t.string "reference"\n    t.string "code"\n    t.bigint "customer_id"\n    t.boolean "paid"\n    t.index ["code"], name: "a", unique: true\n    t.index ["customer_id"], name: "b"\n  end\n  create_table "customers", force: :cascade do |t|\n    t.string "name"\n  end\nend';
const RC = (body: string) => `class OrdersController < ApplicationController\n  def index\n${body}\n  end\nend`;
const rb = (body: string, more: F = {}): F => ({ 'db/schema.rb': SCHEMA, 'app/models/order.rb': 'class Order < ApplicationRecord\n  belongs_to :customer\n  scope :recent, -> { where(paid: true) }\nend', 'app/models/customer.rb': 'class Customer < ApplicationRecord\nend', 'app/controllers/orders_controller.rb': RC(body), ...more });
expect('ActiveRecord without an index', rb('    @order = Order.find_by(reference: params[:id])'), 'rails/unindexed-filter', ['orders_controller.rb:3'], 'high');
for (const [why, q] of [['an index', 'find_by(code: 1)'], ['a relation with an index', 'where(customer: c).first'], ['a boolean alone', 'where(paid: true).count'], ['a scope', 'recent.where(reference: 1).first'], ['SQL as text', 'where("reference = ?", 1).first'], ['a joined table', 'where(customer: { name: 1 }).first'], ['one of two has an index', 'where(reference: 1, code: 2).first']]) expect(why, rb(`    @order = Order.${q}`), 'rails/unindexed-filter', []);
expect('a relation loaded per item', rb('    orders = Order.where(paid: true)\n    orders.each do |o|\n      puts o.customer.name\n    end'), 'rails/lazy-load-in-loop', ['orders_controller.rb:5'], 'medium');
expect('includes, in one chain', rb('    Order\n      .includes(:customer)\n      .where(paid: true)\n      .each do |o|\n      puts o.customer.name\n    end'), 'rails/lazy-load-in-loop', []);
expect('includes, in the head', rb('    Order.where(paid: true).includes(:customer).each do |o|\n      puts o.customer.name\n    end'), 'rails/lazy-load-in-loop', []);
expect('nothing loaded, in the head', rb('    Order.where(paid: true).each do |o|\n      puts o.customer.name\n    end'), 'rails/lazy-load-in-loop', ['orders_controller.rb:4']);
expect('includes', rb('    orders = Order.where(paid: true).includes(:customer)\n    orders.each do |o|\n      puts o.customer.name\n    end'), 'rails/lazy-load-in-loop', []);
expect('a query for each item, in another class', rb('    params[:ids].each do |id|\n      Pricing.new.price(id)\n    end', { 'app/services/pricing.rb': 'class Pricing\n  def price(order_id)\n    Order.find(order_id)\n  end\nend' }), 'rails/query-in-loop', ['orders_controller.rb:4'], 'medium');
expect('a fixed list', rb('    %w[a b].each do |c|\n      Order.find_by(code: c)\n    end'), 'rails/query-in-loop', []);

expect('computed for a cache', rb('    @o = Rails.cache.fetch("x") do\n      Order.find_by(reference: 1)\n    end\n    Order.find_by(reference: 2)'), 'rails/unindexed-filter', ['orders_controller.rb:6']);
expect('a polymorphic relation uses the index on type and id', rb('    Order.where(owner: @user, reference: 1).first', { 'db/schema.rb': SCHEMA.replace('t.boolean "paid"', 't.string "owner_type"\n    t.bigint "owner_id"\n    t.index ["owner_type", "owner_id"], name: "o"'), 'app/models/order.rb': 'class Order < ApplicationRecord\n  belongs_to :owner, polymorphic: true\nend' }), 'rails/unindexed-filter', []);

/* ---- GORM */
const GO = (q: string) => `package main\n\nimport "gorm.io/gorm"\n\ntype User struct {\n\tId int\n\tEmail string\n\tName string \`gorm:"index:idx_a,priority:2"\`\n\tToken string \`gorm:"uniqueIndex;column:api_token"\`\n\tTeam int \`gorm:"index:idx_a,priority:1"\`\n\tActive bool\n}\n\nfunc Get(db *gorm.DB, x string) {\n\tvar user User\n\t${q}\n}\nfunc m(db *gorm.DB) { db.AutoMigrate(&User{}) }`;
expect('GORM without an index', { 'db/user.go': GO('db.Where("email = ?", x).First(&user)') }, 'gorm/unindexed-filter', ['user.go:16']);
expect('the second column of an index', { 'db/user.go': GO('db.Where("name = ?", x).First(&user)') }, 'gorm/unindexed-filter', ['user.go:16']);
for (const [why, q] of [['the key', '"id = ?"'], ['a renamed column', '"api_token = ?"'], ['the first column', '"team = ? AND name = ?"'], ['or', '"email = ? OR name = ?"'], ['like', '"email LIKE ?"'], ['a function', '"lower(email) = ?"'], ['a bool alone', '"active = ?"']]) expect(why, { 'db/user.go': GO(`db.Where(${q}, x).First(&user)`) }, 'gorm/unindexed-filter', []);
expect('a scope', { 'db/user.go': GO('db.Scopes(Paginate).Where("email = ?", x).First(&user)') }, 'gorm/unindexed-filter', []);

/* ---- TypeORM */
const TO = (q: string, extra = ''): F => ({ 'src/user.entity.ts': `import { Entity, Column, PrimaryGeneratedColumn, Index } from 'typeorm';\n@Entity('users')\n@Index(['team', 'name'])\nexport class User {\n  @PrimaryGeneratedColumn('uuid') id: string;\n  @Column() email: string;\n  @Column() name: string;\n  @Column() team: string;\n  @Column({ unique: true, name: 'api_token' }) token: string;\n  @Column({ type: 'boolean' }) active: boolean;\n}`, 'src/users.controller.ts': `import { Controller, Get } from '@nestjs/common';\nimport { Repository } from 'typeorm';\n@Controller('users')\nexport class UsersController {\n  constructor(private readonly users: Repository<User>) {}\n  @Get()\n  async one(email: string) {\n    return this.users.${q};\n  }\n}`, 'src/migrations/1.ts': extra });
expect('TypeORM without an index', TO('findOne({ where: { email } })'), 'typeorm/unindexed-filter', ['users.controller.ts:8'], 'high');
for (const [why, q] of [['the key', 'findOneBy({ id: email })'], ['unique', 'findOneBy({ token: email })'], ['the first column', 'find({ where: { team: 1, name: 2 } })'], ['a boolean alone', 'findBy({ active: true })'], ['a relation', 'findBy({ email: { x: 1 } })']]) expect(why, TO(q), 'typeorm/unindexed-filter', []);
expect('an index in a migration', TO('findOneBy({ email })', 'export class A { async up(q) { await q.query(`CREATE INDEX "x" ON "users" ("email")`); } }'), 'typeorm/unindexed-filter', []);

/* ---- names of the frameworks */
cases++; assert.deepStrictEqual(scanFiles('t', files(cs(''))).coverage.frameworks, ['ASP.NET Core', 'Entity Framework']);
console.log(`\x1b[32m✔ ${cases} framework cases passed\x1b[0m`);
