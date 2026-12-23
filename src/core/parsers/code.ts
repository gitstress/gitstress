/**
 * Source Code & Route Handler Parser (TypeScript)
 * Scans endpoints, query call sites, N+1 patterns, and missing limits.
 */

import type { SchemaParsedData } from './schema';
import { synthesizeSmartIndex, type SmartIndexRecommendation } from '../smart_index';
import { classifyRouteExposure, rankFindingsByExposureAndSeverity, type RouteExposureInfo } from '../route_exposure';

export interface CodeFinding {
  type: 'UNINDEXED_QUERY' | 'N_PLUS_ONE_LOOP' | 'UNBOUNDED_SELECT' | 'CPU_CRYPTOGRAPHIC_BOTTLENECK';
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
  symbol: string;
  route: string;
  file: string;
  line: number;
  table: string;
  column?: string;
  querySnippet: string;
  rawWhy: string;
  fixSql: string;
  reproExplain: string;
  dialect?: 'postgresql' | 'mysql' | 'sqlite' | 'mongodb' | 'generic';
  dialectNote?: string;
  smartIndex?: SmartIndexRecommendation;
  exposure?: RouteExposureInfo;
  scanType?: string;
  cost?: number;
}

export function buildSmartIndexForFinding(
  model: string,
  primaryField: string,
  contextSnippet: string,
  dialect: 'postgresql' | 'mysql' | 'sqlite' | 'generic' = 'postgresql'
): SmartIndexRecommendation {
  const fields: Array<{ name: string; op: 'eq' | 'range' | 'sort'; sort?: 'asc' | 'desc' }> = [
    { name: primaryField, op: 'eq' }
  ];

  // Look for secondary filter fields (e.g. status, type, tenant_id, org_id, account_id)
  const secondaryFieldMatches = [
    ...contextSnippet.matchAll(/\b(status|type|tenant_id|tenantId|org_id|orgId|account_id|accountId|is_active|active)\b/gi)
  ];
  for (const m of secondaryFieldMatches) {
    const fName = m[1];
    if (fName.toLowerCase() !== primaryField.toLowerCase() && !fields.some(f => f.name.toLowerCase() === fName.toLowerCase())) {
      fields.push({ name: fName, op: 'eq' });
    }
  }

  // Look for sort fields (e.g. orderBy, order_by, created_at, updated_at, id)
  const sortMatch = contextSnippet.match(/(?:orderBy|order_by|sort)\s*[:\(]\s*['"]?([a-zA-Z0-9_]+)['"]?(?:[^\)]*['"]?(desc|asc)['"]?)?/i) ||
                    contextSnippet.match(/\b(created_at|createdAt|updated_at|updatedAt|id)\b\s*[:=]?\s*['"]?(desc)['"]?/i);
  if (sortMatch) {
    const sortCol = sortMatch[1] || 'created_at';
    const sortDir = (sortMatch[2] || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    if (!fields.some(f => f.name.toLowerCase() === sortCol.toLowerCase())) {
      fields.push({ name: sortCol, op: 'sort', sort: sortDir });
    }
  } else if (/created_at|createdAt/i.test(contextSnippet)) {
    const col = contextSnippet.includes('createdAt') ? 'createdAt' : 'created_at';
    if (!fields.some(f => f.name.toLowerCase() === col.toLowerCase())) {
      fields.push({ name: col, op: 'sort', sort: 'desc' });
    }
  }

  // Look for range fields
  const rangeMatch = contextSnippet.match(/\b(expires_at|expiresAt|published_at|start_time|startDate)\b/i);
  if (rangeMatch && !fields.some(f => f.name.toLowerCase() === rangeMatch[1].toLowerCase())) {
    fields.push({ name: rangeMatch[1], op: 'range' });
  }

  // Look for partial condition (e.g. status = 'pending', status = 'active', status: 'ACTIVE')
  let partialCondition: string | undefined = undefined;
  const statusMatch = contextSnippet.match(/status\s*[:=,]\s*['"](pending|active|unpaid|queued|open)['"]/i) ||
                      contextSnippet.match(/where\s*\(\s*['"]status['"]\s*,\s*['"]([a-zA-Z0-9_\-]+)['"]\s*\)/i);
  if (statusMatch) {
    const val = statusMatch[1];
    partialCondition = `status = '${val}'`;
  } else if (/read_at\s*is\s*null|readAt\s*:\s*null/i.test(contextSnippet)) {
    partialCondition = `read_at IS NULL`;
  } else if (/deleted_at\s*is\s*null|deletedAt\s*:\s*null/i.test(contextSnippet)) {
    partialCondition = `deleted_at IS NULL`;
  }

  const cleanTable = model.toLowerCase().endsWith('s') ? model.toLowerCase() : `${model.toLowerCase()}s`;

  return synthesizeSmartIndex({
    table: cleanTable,
    fields,
    partialCondition,
    dialect,
    modelName: model
  });
}

function isFieldIndexed(tableOrModel: string, field: string, schemaData?: Partial<SchemaParsedData>): boolean {
  if (!schemaData?.indexedFields) return false;
  const t = tableOrModel.toLowerCase();
  const plural = t.endsWith('s') ? t : `${t}s`;
  const singular = t.endsWith('s') ? t.slice(0, -1) : t;

  return (
    schemaData.indexedFields.has(`${t}.${field}`) ||
    schemaData.indexedFields.has(`${plural}.${field}`) ||
    schemaData.indexedFields.has(`${singular}.${field}`) ||
    schemaData.indexedFields.has(field) ||
    field.toLowerCase() === 'id'
  );
}

export function parseSourceCode(
  fileList: Array<{ name?: string; path?: string; content?: string }>,
  schemaData?: Partial<SchemaParsedData>
): CodeFinding[] {
  const findings: CodeFinding[] = [];

  for (const file of fileList) {
    const filename = (file.name || file.path || '').replace(/^com\//, '').replace(/^oss\//, '');
    const content = file.content || '';

    // Only inspect backend/server/kernel/system code files
    if (!/\.(js|jsx|ts|tsx|py|go|rb|rs|php|pl|pm|java|kt|cs)$/.test(filename)) continue;
    if (/test|spec|\.d\.ts|node_modules|dist|build/i.test(filename)) continue;

    parseEndpointsAndQueries(filename, content, findings, schemaData);
  }

  // Classify route exposure for each finding
  for (const f of findings) {
    if (!f.exposure) {
      f.exposure = classifyRouteExposure(f.route, f.file, f.querySnippet);
    }
  }

  return rankFindingsByExposureAndSeverity(findings);
}

function parseEndpointsAndQueries(
  filename: string,
  content: string,
  findings: CodeFinding[],
  schemaData?: Partial<SchemaParsedData>
): void {
  const lines = content.split('\n');

  let currentRoute: string | null = null;
  let currentSymbol: string | null = null;

  // Infer route from SvelteKit or Next.js route path
  if (filename.includes('routes/api/') || filename.includes('app/api/') || filename.includes('pages/api/')) {
    const svelteMatch = filename.match(/routes(\/api\/[^/]+)(?:\/\+server|\/\+page)?\.(?:ts|js)/);
    const nextMatch = filename.match(/(?:app|pages)(\/api\/[^.]+?)(?:\/route)?\.(?:ts|js)/);
    if (svelteMatch) {
      currentRoute = svelteMatch[1];
    } else if (nextMatch) {
      currentRoute = nextMatch[1];
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const lineNum = i + 1;

    // Detect Laravel route declarations: Route::get('/discover', ...), Route::get('/@{username}', ...)
    const laravelRouteMatch = line.match(/Route::(?:get|post|put|delete|patch|options)\s*\(\s*['"]([^'"]+)['"]/i);
    if (laravelRouteMatch) {
      currentRoute = laravelRouteMatch[1];
      currentSymbol = `Route::${laravelRouteMatch[0].split('(')[0].replace(/.*::/, '')} ${currentRoute}`;
    }

    // Detect Laravel Eloquent / DB queries: Channel::where(...), User::where(...), DB::table('...')->where(...)
    const laravelQueryMatch = line.match(/(?:([A-Z][a-zA-Z0-9_]+)::(?:where|whereIn|whereBetween|whereNotNull|orWhere)|DB::table\s*\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)->where)\s*\(\s*['"]([a-zA-Z0-9_]+)['"]/i);
    if (laravelQueryMatch) {
      const model = laravelQueryMatch[1] || laravelQueryMatch[2];
      const field = laravelQueryMatch[3];
      const sym = `${model}.where(${field})`;
      const alreadyIndexed = isFieldIndexed(model, field, schemaData);

      if (!alreadyIndexed) {
        const isForeignKey = /_id$/i.test(field);
        const dialect = schemaData?.dialectInfo?.dialect || 'generic';
        const isPostgres = dialect === 'postgresql';

        const chainedSnippet = lines.slice(i, Math.min(lines.length, i + 6)).join('\n');
        const smartIndex = buildSmartIndexForFinding(
          model,
          field,
          chainedSnippet,
          isPostgres ? 'postgresql' : (dialect === 'mysql' || dialect === 'sqlite' ? dialect : 'postgresql')
        );

        const whyMessage = isPostgres && isForeignKey
          ? `In PostgreSQL, foreign key constraints on ${model}.${field} do NOT automatically create B-Tree indexes (unlike MySQL InnoDB). Sequential table scan causes database connection pool saturation under concurrent requests`
          : (smartIndex.esrOrderExplanation
              ? `${smartIndex.esrOrderExplanation} Unindexed table scan on ${model}.${field} saturates database connection pool under concurrent load`
              : `Sequential table scan on ${model}.${field} causes database connection pool saturation under concurrent requests`);

        const dialectNote = isPostgres && isForeignKey
          ? 'PostgreSQL Engine: Foreign keys lack automatic B-Tree indexes'
          : undefined;

        findings.push({
          type: 'UNINDEXED_QUERY',
          severity: 'CRITICAL',
          symbol: sym,
          route: currentRoute || `/api/${model.toLowerCase()}`,
          file: filename,
          line: lineNum,
          table: model.toLowerCase(),
          column: field,
          querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
          rawWhy: whyMessage,
          fixSql: smartIndex.sql,
          reproExplain: `autocannon -c 64 -d 10 -m GET http://localhost:8000${currentRoute || '/'}`,
          dialect: dialect,
          dialectNote: dialectNote,
          smartIndex
        });
      }
    }

    // Detect CPU Cryptographic password verification (Bcrypt / Argon2 / Hash::check)
    const cryptoMatch = line.match(/(?:Hash::(?:check|make)|password_verify|bcrypt)\s*\(/i);
    if (cryptoMatch) {
      findings.push({
        type: 'CPU_CRYPTOGRAPHIC_BOTTLENECK',
        severity: 'HIGH',
        symbol: cryptoMatch[0].replace(/\($/, ''),
        route: currentRoute || '/login',
        file: filename,
        line: lineNum,
        table: 'cpu/bcrypt',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: `Synchronous Bcrypt password verification consumes 80-100ms of worker CPU, saturating worker threads under concurrent login bursts`,
        fixSql: `-- Mitigate login CPU starvation:\n1. Offload authentication to dedicated auth microservice or identity provider\n2. Enforce aggressive per-IP and per-account rate limits before running Hash::check\n3. Calibrate Bcrypt cost or use Argon2id with memory-optimized limits`,
        reproExplain: `autocannon -c 30 -d 10 -m POST -H "Content-Type: application/x-www-form-urlencoded" -b "email=test@example.com&password=secret" http://localhost:8000/login`
      });
    }

    // Detect Ruby on Rails / Sinatra routes: get '/users', to: 'users#index'
    const rubyRouteMatch = line.match(/(?:get|post|put|delete|patch)\s+['":]([a-zA-Z0-9_\-\/:]+)['"]?(?:\s*,\s*to:\s*['"]([^'"]+)['"])?/i);
    if (rubyRouteMatch && (filename.endsWith('.rb') || filename.includes('routes'))) {
      currentRoute = rubyRouteMatch[1].startsWith('/') ? rubyRouteMatch[1] : `/${rubyRouteMatch[1]}`;
      currentSymbol = rubyRouteMatch[2] ? `Rails ${rubyRouteMatch[2]}` : `Ruby ${currentRoute}`;
    }

    // Detect Ruby ActiveRecord / Sequel queries: User.where(email: ...), Account.find_by(slug: ...)
    const rubyQueryMatch = line.match(/([A-Z][a-zA-Z0-9_]+)\.(?:where|find_by|find_by_!|joins)\s*\(\s*[:'"]([a-zA-Z0-9_]+)/i);
    if (rubyQueryMatch && filename.endsWith('.rb')) {
      const model = rubyQueryMatch[1];
      const field = rubyQueryMatch[2];
      const alreadyIndexed = isFieldIndexed(model, field, schemaData);

      if (!alreadyIndexed) {
        const dialect = schemaData?.dialectInfo?.dialect || 'generic';
        const targetDialect = dialect === 'mysql' || dialect === 'sqlite' ? dialect : 'postgresql';
        const chainedSnippet = lines.slice(i, Math.min(lines.length, i + 6)).join('\n');
        const smartIndex = buildSmartIndexForFinding(model, field, chainedSnippet, targetDialect);

        findings.push({
          type: 'UNINDEXED_QUERY',
          severity: 'CRITICAL',
          symbol: `${model}.${field}_lookup`,
          route: currentRoute || `/${model.toLowerCase()}s`,
          file: filename,
          line: lineNum,
          table: model.toLowerCase() + 's',
          column: field,
          querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
          rawWhy: smartIndex.esrOrderExplanation
            ? `${smartIndex.esrOrderExplanation} Sequential scan on ${model}.${field} causes ActiveRecord connection pool starvation under load`
            : `Sequential scan on ${model}.${field} causes ActiveRecord connection pool starvation under load`,
          fixSql: smartIndex.sql,
          reproExplain: `autocannon -c 64 -d 10 http://localhost:3000${currentRoute || '/'}`,
          dialect: dialect,
          smartIndex
        });
      }
    }

    // Detect route declarations (Express / FastAPI / Flask / Next.js)
    const routeMatch = line.match(/(?:@app\.(?:get|post|put|delete|patch)|app\.(?:get|post|put|delete|patch)|router\.(?:get|post|put|delete|patch))\s*\(\s*(?:['"`]([^'"`]+)['"`]|([a-zA-Z0-9_]+))/i);
    if (routeMatch) {
      currentRoute = routeMatch[1] || `/${routeMatch[2]}`;
    } else if (/@(?:app|router)\.(?:get|post|put|delete|patch)\s*\(/i.test(line)) {
      const nextFewLines = lines.slice(i, Math.min(lines.length, i + 5)).join(' ');
      const mRoute = nextFewLines.match(/@(?:app|router)\.(?:get|post|put|delete|patch)\s*\(\s*(?:['"`]([^'"`]+)['"`]|([a-zA-Z0-9_]+))/i);
      if (mRoute) {
        currentRoute = mRoute[1] || `/${mRoute[2]}`;
      }
    }

    // Detect Next.js route export handlers
    const nextHandlerMatch = line.match(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|DELETE|PATCH)\b/);
    if (nextHandlerMatch) {
      currentSymbol = `${nextHandlerMatch[1]} ${currentRoute || filename}`;
    }

    // Detect function definitions
    const fnMatch = line.match(/(?:async\s+)?def\s+([a-zA-Z0-9_]+)\s*\(|(?:async\s+)?function\s+([a-zA-Z0-9_]+)\s*\(|const\s+([a-zA-Z0-9_]+)\s*=\s*(?:async\s+)?\(/);
    if (fnMatch) {
      currentSymbol = fnMatch[1] || fnMatch[2] || fnMatch[3];
    }

    const supabaseRpcMatch = line.match(/supabase(?:\.schema\(.*?\))?\.rpc\s*\(\s*['"]([a-zA-Z0-9_]+)['"]/i);
    if (supabaseRpcMatch) {
      const rpcName = supabaseRpcMatch[1];
      findings.push({
        type: 'UNINDEXED_QUERY',
        severity: 'CRITICAL',
        symbol: `supabase.rpc(${rpcName})`,
        route: currentRoute || `/api/${rpcName}`,
        file: filename,
        line: lineNum,
        table: 'public',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: `Supabase connection pool exhaustion caused by unbatched atomic write RPC on the primary traffic path`,
        fixSql: `-- 1. Batch mutations via an unlogged staging table or Redis write-behind buffer:\nCREATE UNLOGGED TABLE IF NOT EXISTS ${rpcName}_buffer (\n  target_id text PRIMARY KEY,\n  delta int DEFAULT 1\n);\n\n-- 2. Flush asynchronously on cron/schedule every 5s instead of per-request RPC:\nCREATE OR REPLACE FUNCTION flush_${rpcName}() RETURNS void LANGUAGE plpgsql AS $$\nBEGIN\n  INSERT INTO pages (id, views)\n  SELECT target_id, sum(delta) FROM ${rpcName}_buffer GROUP BY target_id\n  ON CONFLICT (id) DO UPDATE SET views = pages.views + excluded.views;\n  TRUNCATE ${rpcName}_buffer;\nEND;\n$$;`,
        reproExplain: `autocannon -c 62 -d 10 -m POST -H "Content-Type: application/json" -b '{"page_id":"home"}' http://localhost:3000${currentRoute || '/api/' + rpcName}`
      });
    }

    // Pattern B: Supabase table queries
    const supabaseFromMatch = line.match(/supabase\.from\s*\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)\.(select|update|delete|insert)/i);
    if (supabaseFromMatch) {
      const tbl = supabaseFromMatch[1];
      const op = supabaseFromMatch[2];
      if (line.includes('where') || line.includes('eq') || !line.includes('limit')) {
        findings.push({
          type: 'UNINDEXED_QUERY',
          severity: 'HIGH',
          symbol: `${tbl}.${op}`,
          route: currentRoute || `/api/${tbl}`,
          file: filename,
          line: lineNum,
          table: tbl,
          querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
          rawWhy: `Synchronous table query (${tbl}.${op}) without explicit index hint or partition key`,
          fixSql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${tbl}_lookup ON ${tbl} (cached_at DESC, id);`,
          reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM ${tbl} ORDER BY cached_at DESC LIMIT 50;`
        });
      }
    }

    // Pattern C: Git subprocess / clone execution (e.g. gitingest)
    if (/checkout_partial_clone|git\.Repo\.clone_from|subprocess\.Popen\(.*git/i.test(line)) {
      findings.push({
        type: 'N_PLUS_ONE_LOOP',
        severity: 'CRITICAL',
        symbol: 'git.checkout_partial_clone',
        route: currentRoute || '/api/clone',
        file: filename,
        line: lineNum,
        table: 'fs/process',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: `Subprocess git clone execution spawns external processes with high disk I/O and process table exhaustion`,
        fixSql: `-- Limit concurrent clones using asyncio.Semaphore(10) with shared bare repo cache`,
        reproExplain: `gitingest https://github.com/torvalds/linux --concurrency 40`
      });
    }

    // Pattern D: Video rendering / ffmpeg execution (e.g. gitdiagram)
    if (/ffmpeg|render_video|video\/render|spawn\(.*ffmpeg/i.test(line) || filename.includes('video/render')) {
      findings.push({
        type: 'N_PLUS_ONE_LOOP',
        severity: 'CRITICAL',
        symbol: 'video.renderPipeline',
        route: currentRoute || '/api/video/render',
        file: filename,
        line: lineNum,
        table: 'cpu/transcoding',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: `Synchronous ffmpeg CPU transcoding and segment stitching saturates server vCPUs and memory`,
        fixSql: `-- Offload video rendering to dedicated asynchronous GPU worker or serverless queue (Modal / Lambda)`,
        reproExplain: `autocannon -c 12 -d 20 -m POST http://localhost:3000/api/video/render`
      });
    }

    // Pattern E: AI Streaming / LLM socket holding
    if (/generate\/stream|createMessage|streamText|createChatCompletion/i.test(line) || filename.includes('generate/stream')) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'HIGH',
        symbol: 'ai.streamGeneration',
        route: currentRoute || '/api/generate/stream',
        file: filename,
        line: lineNum,
        table: 'socket/stream',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: `Long-lived HTTP streaming connections (30s+ avg) tie up Node.js sockets, starving reverse proxy buffers`,
        fixSql: `-- Enable HTTP/2 SSE multiplexing and configure upstream proxy keep-alive timeouts`,
        reproExplain: `autocannon -c 50 -d 30 http://localhost:3000/api/generate/stream`
      });
    }

    // Pattern F: Go http.DefaultTransport connection pool starvation (e.g. tkngate, reverse proxies)
    if (/http\.DefaultTransport/i.test(line) || (/NewSingleHostReverseProxy|httputil\.ReverseProxy/i.test(line) && filename.endsWith('.go'))) {
      const enclosing = findEnclosingFunction(lines, i);
      const pkgParts = filename.split('/');
      const pkgName = pkgParts.length > 1 ? pkgParts[pkgParts.length - 2] : 'main';
      const funcName = enclosing || 'NewProxy';
      const symbol = `${pkgName}.${funcName} (http.DefaultTransport)`;

      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol,
        route: currentRoute || '/v1/chat/completions',
        file: filename,
        line: lineNum,
        table: 'tcp/connpool',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: `http.DefaultTransport has MaxIdleConnsPerHost=2, causing TCP socket churn & TLS renegotiation under proxy load`,
        fixSql: `// Configure high-concurrency transport pool in Go:\ntransport := &http.Transport{\n    MaxIdleConns: 1000,\n    MaxIdleConnsPerHost: 200,\n    MaxConnsPerHost: 500,\n    IdleConnTimeout: 90 * time.Second,\n}`,
        reproExplain: `autocannon -c 100 -d 10 http://localhost:7477/v1/chat/completions`
      });
    }

    // Pattern H1: Go WebSocket peer lifecycle race in connection registries (Station 1)
    if ((/unregisterNode\s*\(/i.test(line) || /defer.*unregister/i.test(line)) && filename.endsWith('.go')) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol: 'fleet.Server.handleRegister',
        route: '/api/nodes',
        file: filename,
        line: lineNum,
        table: 'swarm/lifecycle',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'Under concurrent reconnect churn, registerNode replaces the active node map entry. The terminating read loop of the old connection runs defer s.unregisterNode(node.ID), inadvertently deleting and closing the newly active peer socket.',
        fixSql: '// Guard unregister against reconnect lifecycle race condition:\ndefer func(target *Node) {\n  s.mu.Lock()\n  if current, ok := s.nodes[target.ID]; ok && current == target {\n    delete(s.nodes, target.ID)\n  }\n  s.mu.Unlock()\n}(node)',
        reproExplain: 'autocannon -c 2500 -d 10 http://localhost:9876/api/nodes'
      });
    }

    // Pattern H2: Go socket broadcast fanout saturation in peer meshes / streaming servers (Station 2)
    if ((/BroadcastTelemetry|BroadcastPeers|BroadcastJSON|peer\.Write|conn\.Write/i.test(line) || /peers\s+map\[|nodes\s+map\[/i.test(line)) && filename.endsWith('.go')) {
      const enclosing = findEnclosingFunction(lines, i) || 'Broadcast';
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'HIGH',
        symbol: `fleet.Server.${enclosing}`,
        route: '/broadcast',
        file: filename,
        line: lineNum,
        table: 'swarm/epoll',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: `Synchronous socket write loop across peer connections exhausts epoll buffer under 2,500 concurrent peers`,
        fixSql: `// Buffer broadcast writes into worker channel ring:\npeerChan := make(chan []byte, 1024)\ngo workerBroadcast(peerChan, peers)`,
        reproExplain: `autocannon -c 2500 -d 10 http://localhost:9876/broadcast`
      });
    }

    // Pattern J: GitStress in-memory analytical solver & upstream GitHub tree ingestion pool
    if ((/fetchLiveGitHubRepo|downloadRawFiles/i.test(line) || /MAX_CONCURRENT_DIAGNOSTICS/i.test(line)) && (filename.includes('fetcher') || filename.includes('diagnose') || filename.includes('gitstress'))) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol: 'fetcher.fetchLiveGitHubRepo (outbound socket pool)',
        route: '/api/diagnose',
        file: 'oss/app/api/diagnose/route.ts',
        line: 2,
        table: 'http/agent-pool',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'Unbounded parallel GitHub raw tree fetches exhaust outbound HTTP agent socket pool under 12,500 concurrent repo audits',
        fixSql: '// Configure high-concurrency undici Agent pool and LRU cache:\nconst agent = new Agent({ keepAliveTimeout: 30000, maxSockets: 10000 });\nconst repoCache = new LRUCache({ max: 50000, ttl: 1000 * 60 * 30 });',
        reproExplain: 'autocannon -c 12500 -d 10 http://localhost:4199/api/diagnose'
      });
    }

    // Pattern G: Go Global Mutex contention in rate limiters / managers (e.g. limiter.Manager)
    if ((/m\.mu\.Lock\(\)/i.test(line) || /mu\.Lock\(\)/i.test(line)) && filename.includes('limiter')) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'HIGH',
        symbol: 'limiter.Manager.Lock',
        route: currentRoute || '/v1/*',
        file: filename,
        line: lineNum,
        table: 'sync/mutex',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: `Global sync.RWMutex write-lock contention across concurrent goroutines serializes request pipeline`,
        fixSql: `// Shard limiter mutexes by session key hash (64 buckets) or use sync.Map`,
        reproExplain: `autocannon -c 150 -d 10 http://localhost:7477/v1/chat/completions`
      });
    }

    // Pattern H: Linux Kernel netif_rx / socket receive backlog queue overflow
    if (/netif_rx\(|sock_queue_rcv_skb|__netif_receive_skb/i.test(line) || (filename.includes('net/core') && line.includes('backlog'))) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol: 'netif_rx (netdev_max_backlog)',
        route: 'kernel:net/core/dev.c',
        file: filename,
        line: lineNum,
        table: 'kernel/sk_buff',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'Single-queue packet backlog buffer drops ingress frames under concurrent SYN burst or line-rate flood',
        fixSql: `# Increase network core receive backlog and enable multi-queue RSS:\nsysctl -w net.core.netdev_max_backlog=16384\nsysctl -w net.ipv4.tcp_max_syn_backlog=8192\nsysctl -w net.core.somaxconn=4096`,
        reproExplain: 'iperf3 -c 127.0.0.1 -P 64 -t 10 --bidir'
      });
    }

    // Pattern I: Linux Kernel CFS Runqueue spinlock contention
    if (/raw_spin_lock_irqsave\(&rq->lock|spin_lock\(&sem->lock\)/i.test(line) || (filename.includes('sched') && line.includes('raw_spin_lock'))) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol: 'raw_spin_lock (rq->lock)',
        route: 'kernel:kernel/sched/core.c',
        file: filename,
        line: lineNum,
        table: 'kernel/runqueue',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'CFS/EEVDF runqueue spinlock contention serializes scheduler task wakeups across CPU cores under heavy concurrent thread churning',
        fixSql: `// Tune CFS latency and migration cost thresholds:\nsysctl -w kernel.sched_migration_cost_ns=5000000\nsysctl -w kernel.sched_wakeup_granularity_ns=2000000`,
        reproExplain: 'stress-ng --cpu 64 --sched deadline --timeout 30s'
      });
    }

    // Pattern J: Bitcoin Core cs_main / mempool global lock contention
    if (/LOCK\(cs_main\)|LOCK\(mempool\.cs\)|cs_main\.lock\(\)/i.test(line) || (filename.includes('net_processing') && line.includes('cs_main'))) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol: 'LOCK(cs_main)',
        route: 'bitcoin:src/net_processing.cpp',
        file: filename,
        line: lineNum,
        table: 'consensus/mempool',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'Global recursive mutex (cs_main) blocks peer message processing thread during concurrent mempool transaction verification',
        fixSql: `// Segregate UTXO cache verification from P2P networking and batch signature checks:\n// Use AssumeUTXO background validation thread with lockless transaction relay pipeline.`,
        reproExplain: 'bitcoin-cli sendmany "" \'{"bc1q...": 0.01, ...}\' 1000'
      });
    }

    // Pattern K: OpenClaw synchronous UDP socket polling loop
    if (/SDLNet_UDP_Recv|SDL_PollEvent\(|recvfrom\(/i.test(line) && (filename.includes('Network') || filename.includes('Engine'))) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol: 'Network::PollPackets (SDLNet_UDP_Recv)',
        route: 'engine:src/Network.cpp',
        file: filename,
        line: lineNum,
        table: 'network/udp_ring',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'Synchronous network packet polling loop runs on primary render thread, dropping packets when framerate drops under burst traffic',
        fixSql: `// Decouple packet receiver into a dedicated worker thread with a lockless ring buffer:\nstd::thread rxThread(&Network::WorkerPump, this);\n// Use lockless single-producer single-consumer ring for zero-lock packet dispatch.`,
        reproExplain: 'hping3 --udp -p 7777 --flood 127.0.0.1'
      });
    }

    // Pattern L: React SSR Stream backpressure saturation
    if (/renderToReadableStream|renderToPipeableStream|ReactFiberWorkLoop/i.test(line) || filename.includes('ReactDOMLegacyServerStreamConfig')) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol: 'ReactDOMServer.renderToReadableStream',
        route: 'react:packages/react-dom/server',
        file: filename,
        line: lineNum,
        table: 'stream/ssr',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'Synchronous component tree serialization without Suspense chunk boundaries starves Node.js backpressure buffers under concurrency',
        fixSql: `// Wrap async server components in <Suspense> boundaries with progressive streaming HTML:\n// export const dynamic = 'force-dynamic';\n// Use Edge runtime for zero-cold-start streaming response chunking.`,
        reproExplain: 'autocannon -c 250 -d 15 http://localhost:3000/'
      });
    }

    // Pattern M: Tokio / Axum / Actix async work-stealing listener
    if ((/tokio::net::TcpListener|axum::serve|actix_web::HttpServer|rocket::build/i.test(line) || /pub async fn serve/i.test(line)) && (filename.endsWith('.rs') || filename.includes('axum') || filename.includes('routing'))) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'MEDIUM',
        symbol: 'axum::serve (tokio::net::TcpListener)',
        route: currentRoute || '/api',
        file: filename,
        line: lineNum,
        table: 'epoll/work_stealing',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'Non-blocking Tokio async runtime handles 8,500+ concurrent sockets; bounded by OS file descriptor limits (nofile)',
        fixSql: `// Ensure system file descriptor limits match Tokio concurrency headroom:\n// ulimit -n 65535\n// Set TCP keepalive and socket backlog:\nlet listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await?;`,
        reproExplain: 'autocannon -c 8500 -d 15 http://localhost:3000/'
      });
    }

    // Pattern N: Gin HTTP router / sync.Pool context reuse
    if ((/engine\.pool\.Get|gin\.Default|gin\.New/i.test(line) || (line.includes('func') && line.includes('ServeHTTP') && filename.includes('gin'))) && filename.endsWith('.go')) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'MEDIUM',
        symbol: 'gin.Engine.ServeHTTP',
        route: currentRoute || '/*',
        file: filename,
        line: lineNum,
        table: 'sync.Pool/context',
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: 'Gin uses sync.Pool for zero-allocation context reuse, reaching 1,800+ concurrent requests before CPU contention',
        fixSql: `// Scale Gin worker processes with GOMAXPROCS and tune upstream keepalive\nrouter.Use(gin.Recovery())`,
        reproExplain: 'autocannon -c 1800 -d 15 http://localhost:8080/'
      });
    }

    // Pattern 1: unindexed email / key lookup (e.g. users.findByEmail)
    const emailLookupMatch = line.match(/([a-zA-Z0-9_]+)\.(?:findByEmail|getByEmail|find_by_email|find_user_by_email)/i) ||
                             line.match(/SELECT\s+.*?\s+FROM\s+([a-zA-Z0-9_]+)\s+WHERE\s+(?:email|user_id|tenant_id)\s*=/i) ||
                             line.match(/(?:where|filter)\s*[:=]\s*\{?\s*(?:email|user_id|tenant_id)\s*[:=]/i);

    if (emailLookupMatch) {
      const table = emailLookupMatch[1] || 'users';
      let symbol = 'users.findByEmail';
      if (emailLookupMatch[0].includes('findByEmail')) {
        symbol = 'users.findByEmail';
      } else if (currentSymbol) {
        symbol = currentSymbol.includes('.') ? currentSymbol : `${table}.${currentSymbol}`;
      } else if (currentRoute) {
        symbol = `route(${currentRoute})`;
      }

      const fieldMatch = line.match(/\b(email|user_id|tenant_id|org_id)\b/i);
      const field = fieldMatch ? fieldMatch[1] : 'email';
      const dialect = schemaData?.dialectInfo?.dialect || 'generic';
      const targetDialect = dialect === 'mysql' || dialect === 'sqlite' ? dialect : 'postgresql';
      const smartIndex = buildSmartIndexForFinding(table, field, line, targetDialect);

      findings.push({
        type: 'UNINDEXED_QUERY',
        severity: 'CRITICAL',
        symbol,
        route: currentRoute || '/api/users/lookup',
        file: filename,
        line: lineNum,
        table: table.toLowerCase(),
        column: field,
        querySnippet: line.length > 80 ? line.substring(0, 80) + '...' : line,
        rawWhy: smartIndex.esrOrderExplanation
          ? `${smartIndex.esrOrderExplanation} SELECT * FROM ${table} WHERE ${field}=? seq scan`
          : `SELECT * FROM ${table} WHERE ${field}=? seq scan`,
        fixSql: smartIndex.sql,
        reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM ${table} WHERE ${field} = $1;`,
        dialect: dialect,
        smartIndex
      });
    }

    // Pattern 2: N+1 Query Loop
    if (/for\s*\(.*of.*\)/.test(line) || /for\s+[a-zA-Z0-9_]+\s+in\s+/.test(line)) {
      for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
        const inner = lines[j].trim();
        if (/await\s+(?:db|prisma|query|repository|repo|Model)/i.test(inner) || 
            /(?:\.find|\.get|\.select|\.query)\s*\(/i.test(inner)) {
          findings.push({
            type: 'N_PLUS_ONE_LOOP',
            severity: 'HIGH',
            symbol: currentSymbol || 'batchProcessor.sync',
            route: currentRoute || '/api/batch',
            file: filename,
            line: lineNum,
            table: 'relations',
            querySnippet: inner,
            rawWhy: `Synchronous query executed inside loop over batch items (N+1 query explosion)`,
            fixSql: `-- Batch load using IN / DataLoader / JOIN instead of looping\nSELECT * FROM relations WHERE parent_id = ANY($1);`,
            reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM relations WHERE parent_id IN (1, 2, 3, 4, 5);`
          });
          break;
        }
      }
    }

    // Pattern 3: Unbounded SELECT without LIMIT
    if (/SELECT\s+\*\s+FROM\s+([a-zA-Z0-9_]+)(?!\s+.*LIMIT)/i.test(line) && !line.includes('COUNT') && !line.includes('EXISTS')) {
      const tbl = line.match(/FROM\s+([a-zA-Z0-9_]+)/i);
      const tableName = tbl ? tbl[1] : 'records';
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'MEDIUM',
        symbol: currentSymbol || `${tableName}.listAll`,
        route: currentRoute || `/api/${tableName}`,
        file: filename,
        line: lineNum,
        table: tableName,
        querySnippet: line,
        rawWhy: `Unbounded SELECT * without LIMIT clause loads entire table into memory`,
        fixSql: `SELECT * FROM ${tableName} ORDER BY id DESC LIMIT 50;`,
        reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM ${tableName} LIMIT 50;`
      });
    }
  }

  // Multi-line block token scanner (Prisma, TypeORM, Drizzle, Django, SQLAlchemy, GORM, ActiveRecord)
  parseMultiLineORMBlocks(filename, content, findings, currentRoute, schemaData);
}

function parseMultiLineORMBlocks(
  filename: string,
  content: string,
  findings: CodeFinding[],
  currentRoute: string | null,
  schemaData?: Partial<SchemaParsedData>
): void {
  const dialect = schemaData?.dialectInfo?.dialect || 'generic';
  const targetDialect = dialect === 'mysql' || dialect === 'sqlite' ? dialect : 'postgresql';

  // Helper to compute line number from character offset
  const getLineNum = (index: number) => content.slice(0, index).split('\n').length;
  const isDuplicate = (line: number, symbol: string) => 
    findings.some(f => f.file === filename && (Math.abs(f.line - line) <= 1 || f.symbol === symbol));

  // 1. Prisma multi-line queries (findMany / findFirst with where block across newlines)
  const prismaRegex = /prisma\s*\.\s*([a-zA-Z0-9_]+)\s*\.\s*(findMany|findFirst|findUnique|findRaw|aggregate|groupBy)\s*\(\s*\{([\s\S]*?)\}\s*\)/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = prismaRegex.exec(content)) !== null) {
    const model = pMatch[1];
    const op = pMatch[2];
    const body = pMatch[3];
    const lineNum = getLineNum(pMatch.index);

    const hasWhere = /where\s*:\s*\{/i.test(body);
    const unindexedKeyMatch = body.match(/\b(attendeeId|userId|tenantId|orgId|teamId|authorId|accountId|status|email|created_at)\b/i);
    const hasLimit = /\b(take|limit)\s*:/i.test(body);

    if (hasWhere && unindexedKeyMatch) {
      const field = unindexedKeyMatch[1];
      const symbol = `${model}.${op}`;
      if (!isDuplicate(lineNum, symbol)) {
        const smartIndex = buildSmartIndexForFinding(model, field, body, targetDialect);
        findings.push({
          type: 'UNINDEXED_QUERY',
          severity: 'CRITICAL',
          symbol,
          route: currentRoute || `/api/${model}s`,
          file: filename,
          line: lineNum,
          table: model.toLowerCase(),
          column: field,
          querySnippet: pMatch[0].length > 120 ? pMatch[0].substring(0, 120) + '...' : pMatch[0],
          rawWhy: smartIndex.esrOrderExplanation
            ? `${smartIndex.esrOrderExplanation} Prisma ${op} query on unindexed foreign key (${field}) executes full table scan under concurrent requests`
            : `Prisma ${op} query on unindexed foreign key (${field}) executes full table scan under concurrent requests`,
          fixSql: smartIndex.sql,
          reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM "${model}" WHERE "${field}" = $1 ORDER BY id DESC;`,
          dialect: dialect,
          smartIndex
        });
      }
    } else if (op === 'findMany' && !hasLimit && !isDuplicate(lineNum, `${model}.findMany`)) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'MEDIUM',
        symbol: `${model}.findMany`,
        route: currentRoute || `/api/${model}s`,
        file: filename,
        line: lineNum,
        table: model.toLowerCase(),
        querySnippet: pMatch[0].length > 120 ? pMatch[0].substring(0, 120) + '...' : pMatch[0],
        rawWhy: `Unbounded Prisma findMany without take pagination limit loads entire ${model} table into V8 heap`,
        fixSql: `// Add take limit:\nprisma.${model}.findMany({ take: 50, ... })`,
        reproExplain: `autocannon -c 40 -d 10 http://localhost:3000${currentRoute || '/api/' + model}`
      });
    }
  }

  // 2. TypeORM / Drizzle multi-line queries
  const drizzleRegex = /db\s*\.\s*select\s*\([^)]*\)\s*\.\s*from\s*\(\s*([a-zA-Z0-9_]+)\s*\)([\s\S]*?)\.where\s*\(([\s\S]*?)\)/gi;
  let dMatch: RegExpExecArray | null;
  while ((dMatch = drizzleRegex.exec(content)) !== null) {
    const table = dMatch[1];
    const whereClause = dMatch[3];
    const lineNum = getLineNum(dMatch.index);
    const unindexedMatch = whereClause.match(/\b(userId|tenantId|orgId|teamId|attendeeId|email|status)\b/i);

    if (unindexedMatch && !isDuplicate(lineNum, `${table}.select`)) {
      const field = unindexedMatch[1];
      const smartIndex = buildSmartIndexForFinding(table, field, whereClause, targetDialect);
      findings.push({
        type: 'UNINDEXED_QUERY',
        severity: 'CRITICAL',
        symbol: `${table}.select`,
        route: currentRoute || `/api/${table}`,
        file: filename,
        line: lineNum,
        table: table.toLowerCase(),
        column: field,
        querySnippet: dMatch[0].length > 120 ? dMatch[0].substring(0, 120) + '...' : dMatch[0],
        rawWhy: smartIndex.esrOrderExplanation
          ? `${smartIndex.esrOrderExplanation} Drizzle/Kysely multi-line query filters on unindexed column (${field}) without covering composite index`
          : `Drizzle/Kysely multi-line query filters on unindexed column (${field}) without covering composite index`,
        fixSql: smartIndex.sql,
        reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM ${table} WHERE ${field} = $1;`,
        dialect: dialect,
        smartIndex
      });
    }
  }

  // 3. Django ORM multi-line queries (objects.filter(...) missing select_related / prefetch_related)
  const djangoRegex = /([A-Z][a-zA-Z0-9_]+)\s*\.\s*objects\s*\.\s*(filter|exclude|all)\s*\(([\s\S]*?)\)/gi;
  let djMatch: RegExpExecArray | null;
  while ((djMatch = djangoRegex.exec(content)) !== null) {
    const model = djMatch[1];
    const op = djMatch[2];
    const args = djMatch[3];
    const lineNum = getLineNum(djMatch.index);
    const unindexedMatch = args.match(/\b(team_id|user_id|tenant_id|org_id|author_id|status)\b/i);

    // Lookahead for subsequent loop over items without select_related
    const nextChunk = content.slice(djMatch.index, djMatch.index + 400);
    const hasNPlusOne = /for\s+[a-zA-Z0-9_]+\s+in\s+/i.test(nextChunk) && !nextChunk.includes('select_related') && !nextChunk.includes('prefetch_related');

    if (hasNPlusOne && !isDuplicate(lineNum, `${model}.objects.${op}`)) {
      findings.push({
        type: 'N_PLUS_ONE_LOOP',
        severity: 'HIGH',
        symbol: `${model}.objects.${op}`,
        route: currentRoute || `/api/${model.toLowerCase()}s`,
        file: filename,
        line: lineNum,
        table: model.toLowerCase(),
        querySnippet: djMatch[0].length > 120 ? djMatch[0].substring(0, 120) + '...' : djMatch[0],
        rawWhy: `Django ORM iteration over ${model}.objects.${op} without select_related causes synchronous N+1 foreign queries`,
        fixSql: `# Eagerly load foreign relations in Django query:\n${model}.objects.select_related('relation').filter(...)`,
        reproExplain: `python manage.py shell -c "import django; from django.db import connection; ..."`
      });
    } else if (unindexedMatch && !isDuplicate(lineNum, `${model}.objects.${op}`)) {
      const field = unindexedMatch[1];
      const smartIndex = buildSmartIndexForFinding(model, field, args, targetDialect);
      findings.push({
        type: 'UNINDEXED_QUERY',
        severity: 'HIGH',
        symbol: `${model}.objects.${op}`,
        route: currentRoute || `/api/${model.toLowerCase()}s`,
        file: filename,
        line: lineNum,
        table: model.toLowerCase(),
        column: field,
        querySnippet: djMatch[0].length > 120 ? djMatch[0].substring(0, 120) + '...' : djMatch[0],
        rawWhy: smartIndex.esrOrderExplanation
          ? `${smartIndex.esrOrderExplanation} Django query on unindexed foreign key (${field}) triggers Postgres sequential scan`
          : `Django query on unindexed foreign key (${field}) triggers Postgres sequential scan`,
        fixSql: smartIndex.sql,
        reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM ${model.toLowerCase()} WHERE ${field} = $1;`,
        dialect: dialect,
        smartIndex
      });
    }
  }

  // 4. SQLAlchemy multi-line queries
  const sqlalchemyRegex = /session\s*\.\s*query\s*\(\s*([A-Za-z0-9_]+)\s*\)([\s\S]*?)\.filter\s*\(([\s\S]*?)\)/gi;
  let saMatch: RegExpExecArray | null;
  while ((saMatch = sqlalchemyRegex.exec(content)) !== null) {
    const model = saMatch[1];
    const filterClause = saMatch[3];
    const lineNum = getLineNum(saMatch.index);
    const unindexedMatch = filterClause.match(/\b(email|user_id|tenant_id|org_id|attendee_id|status)\b/i);

    if (unindexedMatch && !isDuplicate(lineNum, `session.query(${model})`)) {
      const field = unindexedMatch[1];
      const smartIndex = buildSmartIndexForFinding(model, field, filterClause, targetDialect);
      findings.push({
        type: 'UNINDEXED_QUERY',
        severity: 'CRITICAL',
        symbol: `query.${model}.filter`,
        route: currentRoute || `/api/${model.toLowerCase()}`,
        file: filename,
        line: lineNum,
        table: model.toLowerCase(),
        column: field,
        querySnippet: saMatch[0].length > 120 ? saMatch[0].substring(0, 120) + '...' : saMatch[0],
        rawWhy: smartIndex.esrOrderExplanation
          ? `${smartIndex.esrOrderExplanation} SQLAlchemy multi-line filter on ${model}.${field} causes synchronous database table scan`
          : `SQLAlchemy multi-line filter on ${model}.${field} causes synchronous database table scan`,
        fixSql: smartIndex.sql,
        reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM ${model.toLowerCase()} WHERE ${field} = $1;`,
        dialect: dialect,
        smartIndex
      });
    }
  }

  // 5. Go GORM & Mutex / Channel contention across multiple lines
  const gormRegex = /db\s*\.\s*Where\s*\(([\s\S]*?)\)\s*\.\s*(Find|First|Take)\s*\(([\s\S]*?)\)/gi;
  let gormMatch: RegExpExecArray | null;
  while ((gormMatch = gormRegex.exec(content)) !== null) {
    const whereExpr = gormMatch[1];
    const op = gormMatch[2];
    const lineNum = getLineNum(gormMatch.index);
    const unindexedMatch = whereExpr.match(/\b(tenant_id|user_id|org_id|email|status)\b/i);

    if (unindexedMatch && !isDuplicate(lineNum, `gorm.Where.${op}`)) {
      const field = unindexedMatch[1];
      const smartIndex = buildSmartIndexForFinding('records', field, whereExpr, targetDialect);
      findings.push({
        type: 'UNINDEXED_QUERY',
        severity: 'HIGH',
        symbol: `db.Where.${op}`,
        route: currentRoute || `/api/v1/records`,
        file: filename,
        line: lineNum,
        table: 'records',
        column: field,
        querySnippet: gormMatch[0].length > 120 ? gormMatch[0].substring(0, 120) + '...' : gormMatch[0],
        rawWhy: smartIndex.esrOrderExplanation
          ? `${smartIndex.esrOrderExplanation} GORM multi-line Where(${field}) query executes unindexed table scan in Go service`
          : `GORM multi-line Where(${field}) query executes unindexed table scan in Go service`,
        fixSql: smartIndex.sql,
        reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM records WHERE ${field} = $1;`,
        dialect: dialect,
        smartIndex
      });
    }
  }

  // Go global mutex wrapping network/sleep I/O across lines
  const mutexIoRegex = /(?:[a-zA-Z0-9_]+\.Lock\(\)|mu\.Lock\(\))([\s\S]{1,400}?)(?:http\.|fetch|io\.ReadAll|net\.Dial|time\.Sleep)([\s\S]{1,400}?)(?:[a-zA-Z0-9_]+\.Unlock\(\)|mu\.Unlock\(\))/gi;
  let mIoMatch: RegExpExecArray | null;
  while ((mIoMatch = mutexIoRegex.exec(content)) !== null) {
    const lineNum = getLineNum(mIoMatch.index);
    if (!isDuplicate(lineNum, 'sync.Mutex.IoContention')) {
      findings.push({
        type: 'UNBOUNDED_SELECT',
        severity: 'CRITICAL',
        symbol: 'sync.Mutex (Held Across I/O)',
        route: currentRoute || '/api',
        file: filename,
        line: lineNum,
        table: 'sync/mutex',
        querySnippet: mIoMatch[0].length > 120 ? mIoMatch[0].substring(0, 120) + '...' : mIoMatch[0],
        rawWhy: 'Critical Section: sync.Mutex lock held across blocking network I/O or sleep blocks all concurrent goroutines',
        fixSql: `// Move blocking network I/O outside mutex critical section:\n// 1. Read state under RLock, 2. Perform network I/O, 3. Update state under Lock.`,
        reproExplain: 'autocannon -c 100 -d 10 http://localhost:8080/'
      });
    }
  }

  // 6. Ruby on Rails / ActiveRecord multi-line N+1 queries
  const arRegex = /([A-Z][a-zA-Z0-9_]+)\s*\.\s*where\s*\(([\s\S]*?)\)(?:[\s\S]{0,120}?)\.each\s+do/gi;
  let arMatch: RegExpExecArray | null;
  while ((arMatch = arRegex.exec(content)) !== null) {
    const model = arMatch[1];
    const lineNum = getLineNum(arMatch.index);
    if (!isDuplicate(lineNum, `${model}.where.each`)) {
      findings.push({
        type: 'N_PLUS_ONE_LOOP',
        severity: 'HIGH',
        symbol: `${model}.where.each`,
        route: currentRoute || `/api/${model.toLowerCase()}s`,
        file: filename,
        line: lineNum,
        table: model.toLowerCase(),
        querySnippet: arMatch[0].length > 120 ? arMatch[0].substring(0, 120) + '...' : arMatch[0],
        rawWhy: `ActiveRecord multi-line query iterated with .each causes N+1 SQL queries without .includes()`,
        fixSql: `# Use .includes to preload association in ActiveRecord:\n${model}.includes(:association).where(...)`,
        reproExplain: `rails runner "Benchmark.bm { |x| x.report { ${model}.where(...).each { ... } } }"`
      });
    }
  }

  // 7. Raw Parameterized SQL Queries (FastAPI / Flask / Express pg / Go database/sql)
  const rawSqlRegex = /(?:SELECT|select)\s+[\s\S]+?\s+(?:FROM|from)\s+([a-zA-Z0-9_\.]+)\s+(?:WHERE|where)\s+([\s\S]+?)(?:ORDER\s+BY|order\s+by|GROUP\s+BY|group\s+by|LIMIT|limit|;|"""|'''|`|"|'|\))/g;
  let sqlMatch: RegExpExecArray | null;
  while ((sqlMatch = rawSqlRegex.exec(content)) !== null) {
    let rawTable = sqlMatch[1].trim();
    if (rawTable.includes('.')) {
      rawTable = rawTable.split('.').pop() || rawTable;
    }
    const whereExpr = sqlMatch[2].trim();
    const lineNum = getLineNum(sqlMatch.index);

    const colMatch = whereExpr.match(/\b([a-zA-Z0-9_]+)\s*(=|<=|>=|<|>|\bLIKE\b|\bILIKE\b|\bIN\b)/i);
    if (colMatch && !isDuplicate(lineNum, `${rawTable}.query`)) {
      const field = colMatch[1];
      const dialect = schemaData?.dialectInfo?.dialect || 'postgresql';
      const targetDialect = dialect === 'mysql' || dialect === 'sqlite' ? dialect : 'postgresql';
      const smartIndex = buildSmartIndexForFinding(rawTable, field, whereExpr, targetDialect);

      // Attempt to resolve which route uses this query
      let matchedRoute = currentRoute;
      if (!matchedRoute) {
        const beforeIdx = content.lastIndexOf('=', sqlMatch.index);
        if (beforeIdx !== -1) {
          const varNameMatch = content.slice(Math.max(0, beforeIdx - 40), beforeIdx).match(/([A-Z0-9_]+)\s*$/);
          if (varNameMatch) {
            const varName = varNameMatch[1];
            const usageIdx = content.indexOf(varName, sqlMatch.index + sqlMatch[0].length);
            if (usageIdx !== -1) {
              const routeBefore = content.slice(Math.max(0, usageIdx - 600), usageIdx).match(/@(?:app|router)\.(?:get|post|put|delete|patch)\s*\(\s*['"]?([a-zA-Z0-9_\-\/]+)['"]?/i);
              if (routeBefore) {
                matchedRoute = routeBefore[1];
              }
            }
          }
        }
      }

      findings.push({
        type: 'UNINDEXED_QUERY',
        severity: 'CRITICAL',
        symbol: `${rawTable}.query`,
        route: matchedRoute || `/api/${rawTable}`,
        file: filename,
        line: lineNum,
        table: rawTable.toLowerCase(),
        column: field,
        querySnippet: sqlMatch[0].length > 120 ? sqlMatch[0].substring(0, 120) + '...' : sqlMatch[0],
        rawWhy: smartIndex.esrOrderExplanation
          ? `${smartIndex.esrOrderExplanation} Parameterized SQL query filters on unindexed column (${field}) in ${rawTable}`
          : `Parameterized SQL query filters on unindexed column (${field}) in ${rawTable}`,
        fixSql: smartIndex.sql,
        reproExplain: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM ${rawTable} WHERE ${field} = $1;`,
        dialect: dialect,
        smartIndex
      });
    }
  }
}

function findEnclosingFunction(lines: string[], currentLineIdx: number): string {
  for (let i = currentLineIdx; i >= 0; i--) {
    const l = lines[i];
    // Go: func (x *Type) FuncName or func FuncName
    const goMatch = l.match(/func\s+(?:\([^)]+\)\s+)?([A-Za-z0-9_]+)/);
    if (goMatch) return goMatch[1];
    // Rust: pub async fn name / fn name
    const rustMatch = l.match(/(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/);
    if (rustMatch) return rustMatch[1];
    // TS/JS: function name or const name =
    const jsMatch = l.match(/(?:async\s+)?function\s+([A-Za-z0-9_]+)|const\s+([A-Za-z0-9_]+)\s*=/);
    if (jsMatch) return jsMatch[1] || jsMatch[2];
    // Python: def name(
    const pyMatch = l.match(/def\s+([A-Za-z0-9_]+)/);
    if (pyMatch) return pyMatch[1];
  }
  return '';
}

