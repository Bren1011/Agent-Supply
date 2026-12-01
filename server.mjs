
import express from 'express';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { load } from 'cheerio';
import { rateLimit } from 'express-rate-limit';
import { appendFileSync, readFileSync } from 'node:fs';

const app = express();
const payTo = process.env.PAY_TO;
const enabled =
  /^0x[a-fA-F0-9]{40}$/.test(payTo || '') &&
  !/^0x0{40}$/.test(payTo);

const network = process.env.PAYMENT_NETWORK || 'eip155:84532';
const EVENTS_FILE = '/data/events.jsonl';
const WEB_PRICE = '0.02';

const catalog = [
  {
    id: 'web',
    name: 'Webpage extraction',
    price: WEB_PRICE,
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
app.use(express.json({ limit: '128kb' }));
app.use(rateLimit({ windowMs: 60000, limit: 60 }));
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

// Read stored events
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

// Record successful payment receipts
function recordTransaction(r) {
  const header = r.getHeader('payment-response');

  if (!header || r.statusCode !== 200) return;

  try {
    const receipt = JSON.parse(
      Buffer.from(String(header), 'base64').toString('utf8')
    );

    if (receipt.success !== true || !receipt.transaction) {
      return;
    }

    record({
      type: 'transaction',
      service: 'web',
      amount: WEB_PRICE,
      currency: 'USDC',
      network: receipt.network || network,
      payer: receipt.payer,
      transaction: receipt.transaction,
      success: true
    });
  } catch (e) {
    console.error('Transaction recording failed:', e.message);
  }
}

// Admin authentication
function requireAdmin(q, r, next) {
  if (
    !process.env.ADMIN_TOKEN ||
    q.get('authorization') !== `Bearer ${process.env.ADMIN_TOKEN}`
  ) {
    return r.sendStatus(401);
  }

  r.set('Cache-Control', 'no-store');
  next();
}

// Public service catalog
app.get('/api/catalog', (q, r) => {
  r.json({
    network,
    paymentEnabled: enabled,
    services: catalog
  });
});

// API discovery
app.get('/openapi.json', (q, r) => {
  r.json({
    openapi: '3.1.0',
    info: {
      title: 'Agent Supply',
      version: '0.1.0'
    },
    paths: {
      '/api/web': {
        post: {
          summary: 'Extract supplied HTML; $0.02 testnet USDC',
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
            402: { description: 'x402 payment required' },
            503: { description: 'Wallet not configured' }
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
    'Testnet agent utilities. ' +
    'Discover services at /api/catalog and schemas at /openapi.json. ' +
    'POST /api/web with supplied HTML. ' +
    'POST /api/requests with a task description; never include secrets.'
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

  if (!record({ type: 'capability_request', task })) {
    return r.sendStatus(503);
  }

  r.status(202).json({
    accepted: true,
    note: 'Research submission, not a fulfillment promise'
  });
});

// Validate and track web requests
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
      error: 'Testnet payment wallet not configured'
    });
  }

  r.on('finish', () => {
    record({
      type: 'web_request',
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
  const server = new x402ResourceServer(
    new HTTPFacilitatorClient({
      url:
        process.env.FACILITATOR_URL ||
        'https://x402.org/facilitator'
    })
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

    r.json({
      requests: events.filter(
        e => e.type === 'web_request'
      ).length,
      paymentChallenges: events.filter(
        e => e.status === 402
      ).length,
      settlementHeaderResponses: events.filter(
        e => e.status === 200 && e.settlementHeaderPresent
      ).length,
      capabilityRequests: events.filter(
        e => e.type === 'capability_request'
      )
    });
  } catch (e) {
    console.error('Metrics unavailable:', e.message);
    r.status(500).json({ error: 'Metrics unavailable' });
  }
});

// Protected transaction ledger
app.get('/api/admin/transactions', requireAdmin, (q, r) => {
  try {
    const events = readEvents();

    const transactions = [
      ...new Map(
        events
          .filter(e => e.type === 'transaction' && e.success)
          .map(e => [`${e.network}:${e.transaction}`, e])
      ).values()
    ].reverse();

    const total = transactions.reduce(
      (sum, t) => sum + Number(t.amount),
      0
    );

    r.json({
      totalTransactions: transactions.length,
      totalUSDC: total.toFixed(2),
      transactions
    });
  } catch (e) {
    console.error('Ledger unavailable:', e.message);
    r.status(500).json({ error: 'Ledger unavailable' });
  }
});

// Start server
app.listen(process.env.PORT || 3000, () => {
  console.log(
    'Agent Supply running; testnet wallet configured:',
    enabled
  );
});
