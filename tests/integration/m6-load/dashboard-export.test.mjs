import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertDashboardConnectedTrace,
  dashboardExportSpans,
} from './dashboard-export.mjs';

const trace = '1234567890abcdef1234567890abcdef';
const parent = '1234567890abcdef';
const other = 'abcdefabcdefabcdefabcdefabcdefab';
const last = 'fedcbafedcbafedcbafedcbafedcbafe';
const candidate = [{ traceparent: `00-${trace}-${parent}-01`, revision: '42' }];
const link = (traceId, spanId, revision) => ({
  traceId,
  spanId,
  attributes: [
    { key: 'merchant.journal.revision', value: { stringValue: revision } },
  ],
});
const span = (name, traceId, spanId, parentSpanId, links = []) => ({
  name,
  traceId,
  spanId,
  ...(parentSpanId ? { parentSpanId } : {}),
  links,
});
const exported = {
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'merchant-api' } },
        ],
      },
      scopeSpans: [
        {
          spans: [
            span('HTTP POST', trace, parent),
            span('payment.attempt', other, parent, undefined, [
              { traceId: trace, spanId: parent, attributes: [] },
            ]),
            span('mock-payment.hosted.outcome', last, parent, undefined, [
              { traceId: other, spanId: parent, attributes: [] },
            ]),
            span(
              'mock-payment.webhook.dispatch',
              last,
              '1111111111111111',
              parent,
            ),
            span(
              'mock-payment.webhook.receive',
              last,
              '2222222222222222',
              '1111111111111111',
            ),
          ],
        },
      ],
    },
    {
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'merchant-worker' } },
        ],
      },
      scopeSpans: [
        {
          spans: [
            span('OrderPlaced notification', trace, '3333333333333333', parent),
          ],
        },
      ],
    },
    {
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'dagster-elt' } },
        ],
      },
      scopeSpans: [
        {
          spans: [
            span(
              'dagster.operational_pipeline.extract',
              last,
              '4444444444444444',
              undefined,
              [link(trace, parent, '42')],
            ),
          ],
        },
      ],
    },
  ],
};

test('compares dashboard OTLP export against one persisted order revision', () => {
  assert.equal(dashboardExportSpans(exported).length, 7);
  assert.doesNotThrow(() => assertDashboardConnectedTrace(exported, candidate));
  assert.throws(
    () =>
      assertDashboardConnectedTrace(exported, [
        { ...candidate[0], revision: '43' },
      ]),
    /No single OrderPlaced journal revision/u,
  );
  assert.throws(
    () =>
      dashboardExportSpans({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'api' } },
              ],
            },
            scopeSpans: 'malformed',
          },
        ],
      }),
    /scopeSpans/u,
  );
  assert.throws(
    () =>
      dashboardExportSpans({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'api' } },
              ],
            },
            scopeSpans: [{ spans: {} }],
          },
        ],
      }),
    /spans/u,
  );
  assert.throws(
    () =>
      dashboardExportSpans({ resourceSpans: [{ scopeSpans: 'malformed' }] }),
    /scopeSpans/u,
  );
  assert.throws(
    () =>
      dashboardExportSpans({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'api' } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    name: 'span',
                    traceId: trace,
                    spanId: parent,
                    links: [{ traceId: 'bad', spanId: parent }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    /span link/u,
  );
});
