import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { createFacilitatorConfig } from '@coinbase/x402';
import { load } from 'cheerio';
import { rateLimit } from 'express-rate-limit';
import { appendFileSync, readFileSync } from 'node:fs';

const app = express();

const network =
  process.env.PAYMENT_NETWORK || 'eip155:84532';

const MAINNET = 'eip155:8453';
const TESTNET = 'eip155:84532';
const isMainnet = network === MAINNET;
const paymentMode = isMainnet ? 'live' : 'test';

const payTo = process.env.PAY_TO;
const EVENTS_FILE = '/data/events.jsonl';
const WEB_PRICE = '0.02';

const validWallet =
  /^0x[a-fA-F0-9]{40}$/.test(payTo || '') &&
  !/^0x0{40}$/.test(payTo);

const hasCredentials =
  !!process.env.CDP_API_KEY_ID &&
  !!process.env.CDP_API_KEY_SECRET;

const enabled =
  validWallet &&
  (network === TESTNET ||
    (isMainnet && hasCredentials));

const catalog = [
  {
    id: 'web',
    name: 'Webpage extraction',
    price: WEB_PRICE,
    currency: 'USDC',
    status: 'ready',
    input: {
      html: '<h1>Example</h1><p>Content</p>'
    },
    description:
      'Extract title, headings and text from supplied HTML. No remote fetching.'
  },
  {
    id: 'document',
    name: 'Document extraction',
    price: '0.05',
    status: 'planned'
  },
  {
    id: 'business',
    name: 'Business lookup',
    price: '0.10',
    status: 'planned'
  }
];

app.disable('x-powered-by');

// TEMPORARY: Railway proxy diagnostics
app.use((req, res, next) => {
  if (req.path === '/health') {
    console.log('[PROXY_DIAGNOSTIC]', JSON.stringify({
      socketIP: req.socket.remoteAddress,
      expressIP: req.ip,
      forwardedFor: req.get('x-forwarded-for') || null,
      realIP: req.get('x-real-ip') || null
    }));
  }
  next();
});
app.use(express.json({ limit: '128kb' }));
app.use(rateLimit({
  windowMs: 60000,
  limit: 60
}));
app.use(express.static('public'));

// Persistent event storage

function record(event) {
  try {
    appendFileSync(
      EVENTS_FILE,
      JSON.stringify({
        time: new Date().toISOString(),
        ...event
      }) + '\n',
      { mode: 0o600 }
    );
    return true;
  } catch (e) {
    console.error('Event logging failed:', e.message);
    return false;
  }
}

function readEvents() {
  try {
    return readFileSync(EVENTS_FILE, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(JSON.parse);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

// Transaction recording

function recordTransaction(r) {
  const header = r.getHeader('payment-response');

  if (!header || r.statusCode !== 200) return;

  try {
    const receipt = JSON.parse(
      Buffer.from(String(header), 'base64')
        .toString('utf8')
    );

    if (
      receipt.success !== true ||
      !receipt.transaction ||
      receipt.network !== network
    ) {
      return;
    }

    record({
      type: 'transaction',
      service: 'web',
      amount: WEB_PRICE,
      currency: 'USDC',
      network: receipt.network,
      mode: paymentMode,
      payer: receipt.payer,
      transaction: receipt.transaction,
      success: true
    });
  } catch (e) {
    console.error(
      'Transaction recording failed:',
      e.message
    );
  }
}

// Transaction aggregation

function getTransactions(events) {
  return [
    ...new Map(
      events
        .filter(e =>
          e.type === 'transaction' && e.success
        )
        .map(e => [
          `${e.network}:${e.transaction}`,
          e
        ])
    ).values()
  ].reverse();
}

function summarizeTransactions(transactions) {
  const live = transactions.filter(
    t => t.network === MAINNET
  );

  const test = transactions.filter(
    t => t.network === TESTNET
  );

  function total(items) {
    return (
      items.reduce(
        (sum, t) =>
          sum + Math.round(Number(t.amount) * 100),
        0
      ) / 100
    ).toFixed(2);
  }

  return {
    liveTransactions: live.length,
    liveUSDC: total(live),
    testTransactions: test.length,
    testUSDC: total(test)
  };
}

// Admin authentication

function requireAdmin(q, r, next) {
  r.set('Cache-Control', 'no-store');

  const token = process.env.ADMIN_TOKEN;
  const actual = Buffer.from(q.get('authorization') || '');
  const expected = Buffer.from(`Bearer ${token || ''}`);

  if (
    !token ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  ) {
    return r.sendStatus(401);
  }

  next();
}
// Public service catalog

app.get('/api/catalog', (q, r) => {
  r.json({
    network,
    paymentMode,
    paymentEnabled: enabled,
    services: catalog
  });
});

// Health endpoint

app.get('/health', (q, r) => {
  r.json({
    status: 'online',
    network,
    paymentMode,
    paymentEnabled: enabled
  });
});

// API discovery

app.get('/openapi.json', (q, r) => {
  r.json({
    openapi: '3.1.0',
    info: {
      title: 'Agent Supply',
      version: '0.2.0'
    },
    paths: {
      '/api/web': {
        post: {
          summary:
            `Extract supplied HTML; ${WEB_PRICE} USDC (${paymentMode})`,
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['html'],
                  properties: {
                    html: {
                      type: 'string',
                      maxLength: 100000
                    }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Extracted data' },
            402: {
              description: 'x402 payment required'
            },
            503: {
              description: 'Payments unavailable'
            }
          }
        }
      },
      '/api/requests': {
        post: {
          summary: 'Request a missing capability',
          responses: {
            202: { description: 'Recorded' }
          }
        }
      }
    }
  });
});

// Agent-readable discovery

app.get('/llms.txt', (q, r) => {
  r.type('text/plain').send(
    '# Agent Supply\n' +
    `Agent utilities. Payment mode: ${paymentMode}.\n` +
    `Network: ${network}.\n` +
    'Discover services at /api/catalog.\n' +
    'API schemas at /openapi.json.\n' +
    'POST /api/web with supplied HTML.\n' +
    'POST /api/requests to request a missing capability.\n' +
    'Never include secrets.'
  );
});

// Missing capability requests

app.post('/api/requests', (q, r) => {
  const task = q.body?.task;

  if (
    typeof task !== 'string' ||
    !task.trim() ||
    task.length > 2000
  ) {
    return r.status(400).json({
      error: 'Provide task, 1–2000 characters'
    });
  }

  if (!record({
    type: 'capability_request',
    task
  })) {
    return r.sendStatus(503);
  }

  r.status(202).json({
    accepted: true,
    note: 'Research submission, not a fulfillment promise'
  });
});

// Validate and track requests

app.post('/api/web', (q, r, next) => {
  if (
    typeof q.body?.html !== 'string' ||
    !q.body.html.trim() ||
    q.body.html.length > 100000
  ) {
    return r.status(400).json({
      error: 'Supply 1–100000 characters of HTML'
    });
  }

  if (!enabled) {
    return r.status(503).json({
      error: 'Payment configuration unavailable'
    });
  }

  r.on('finish', () => {
    record({
      type: 'web_request',
      service: 'web',
      network,
      mode: paymentMode,
      status: r.statusCode,
      settlementHeaderPresent:
        !!r.getHeader('payment-response')
    });

    recordTransaction(r);
  });

  next();
});

// x402 payment infrastructure

if (enabled) {
      const facilitator = new HTTPFacilitatorClient(
      process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_SECRET
        ? createFacilitatorConfig(
            process.env.CDP_API_KEY_ID,
            process.env.CDP_API_KEY_SECRET
          )
        : {
            url:
              process.env.FACILITATOR_URL ||
              'https://x402.org/facilitator'
          }
    ); 

  const server = new x402ResourceServer(
    facilitator
  ).register(network, new ExactEvmScheme());

  app.use(
    paymentMiddleware(
      {
        'POST /api/web': {
          accepts: [
            {
              scheme: 'exact',
              price: `$${WEB_PRICE}`,
              network,
              payTo
            }
          ],
          description: catalog[0].description,
          mimeType: 'application/json'
        }
      },
      server
    )
  );
}

// Paid webpage extraction

app.post('/api/web', (q, r) => {
  const $ = load(q.body.html);

  $('script,style,noscript,iframe').remove();

  r.json({
    title: $('title').first().text().trim(),
    headings: $('h1,h2,h3')
      .map((_, e) => $(e).text().trim())
      .get()
      .slice(0, 100),
    text: $('body')
      .text()
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 50000)
  });
});

// Protected aggregate metrics

app.get('/api/admin/metrics', requireAdmin, (q, r) => {
  try {
    const events = readEvents();
    const transactions = getTransactions(events);

    r.json({
      network,
      paymentMode,
      requests: events.filter(
        e => e.type === 'web_request'
      ).length,
      paymentChallenges: events.filter(
        e => e.status === 402
      ).length,
      settlementHeaderResponses: events.filter(
        e =>
          e.status === 200 &&
          e.settlementHeaderPresent
      ).length,
      ...summarizeTransactions(transactions),
      capabilityRequests: events.filter(
        e => e.type === 'capability_request'
      )
    });
  } catch (e) {
    console.error('Metrics unavailable:', e.message);
    r.status(500).json({
      error: 'Metrics unavailable'
    });
  }
});

// Protected transaction ledger

app.get(
  '/api/admin/transactions',
  requireAdmin,
  (q, r) => {
    try {
      const transactions = getTransactions(
        readEvents()
      );

      r.json({
        totalTransactions: transactions.length,
        ...summarizeTransactions(transactions),
        transactions
      });
    } catch (e) {
      console.error('Ledger unavailable:', e.message);
      r.status(500).json({
        error: 'Ledger unavailable'
      });
    }
  }
);

// Private read-only browser dashboard (HTTPS required at the ingress).
function requireDashboard(q, r, next) {
  r.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  });
  const token = process.env.ADMIN_TOKEN;
  const actual = Buffer.from(q.get('authorization') || '');
  const expected = Buffer.from('Basic ' + Buffer.from('admin:' + (token || '')).toString('base64'));
  if (!token || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    r.set('WWW-Authenticate', 'Basic realm="Agent Supply", charset="UTF-8"');
    return r.sendStatus(401);
  }
  next();
}

app.get(['/admin', '/admin/'], requireDashboard, (q, r) => {
  r.sendFile(fileURLToPath(new URL('./admin/index.html', import.meta.url)));
});
app.get('/admin/dashboard.js', requireDashboard, (q, r) => {
  r.sendFile(fileURLToPath(new URL('./admin/dashboard.js', import.meta.url)));
});
app.get('/admin/data/metrics', requireDashboard, (q, r) => {
  try {
    const events = readEvents();
    r.json({
      requests: events.filter(e => e.type === 'web_request').length,
      paymentChallenges: events.filter(e => e.status === 402).length,
      settlementHeaderResponses: events.filter(e => e.status === 200 && e.settlementHeaderPresent).length,
      capabilityRequests: events.filter(e => e.type === 'capability_request')
    });
  } catch (e) { r.status(500).json({ error: 'Metrics unavailable' }); }
});
app.get('/admin/data/transactions', requireDashboard, (q, r) => {
  try {
    const transactions = getTransactions(readEvents());
    r.json({ totalTransactions: transactions.length, ...summarizeTransactions(transactions), transactions });
  } catch (e) { r.status(500).json({ error: 'Ledger unavailable' }); }
});

// Start server

app.listen(process.env.PORT || 3000, () => {
  console.log('Agent Supply running');
  console.log('Network:', network);
  console.log('Payment mode:', paymentMode);
  console.log('Payments configured:', enabled);
});
