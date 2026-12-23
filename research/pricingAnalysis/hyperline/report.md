# Hyperline pricing analysis

As of 2026-12-11. Machine-readable copies: `input.json`, `state.json`, `report.json`.

The figures below are list prices from the public pricing page, ex-tax. They are not a signed order form. Growth, Scale, add-ons, implementation, tax and payment-provider fees are unknown and are not treated as zero.

## verdict

Launch is a monthly platform fee plus 0.7% of revenue processed, inside two eligibility gates. Growth and Scale are custom quotes. The usage-billing product advertised on the homepage sits on those unpublished tiers.

The hidden driver is the undefined base called revenue processed, plus the cliffs at $2M annual revenue and 100 active subscriptions, where the only public formula ends.

The main risk: a buyer who needs usage billing, revenue recognition, Salesforce or more than 100 subscriptions cannot compute the bill. A Launch customer who crosses either gate leaves the published price for a quote.

Confidence: medium. The Launch numbers and the August 2026 terms were read from Hyperline. The composition of revenue processed, and every price above Launch, were not.

## scope

Vendor: Hyperline SAS, Paris. Pricing page retrieved 2026-12-11. Terms last updated August 2026. List currency USD. Fees exclusive of tax. Buyer country was not specified.

Assumptions used because the request had no volumes:

- New customer on the published list price.
- Monthly billing, because that is the only published cadence. A year is 12 × $299 plus 0.7% of annual revenue processed.
- Low: $250k revenue processed, 20 active subscriptions. Base: $1M and 50. High: $2M and 100. All on Launch, no add-ons.
- Revenue processed is assumed equal to that billed revenue, ex-tax, summed over the year. Hyperline does not define the base. This assumption is only for the arithmetic.
- A 12-month term is used only to apply the renewal clause. The real term is the order form.

## advertised_vs_actual

The pricing page prints Launch at **$299/month + 0.7% of revenue processed**, for up to $2M annual revenue and 100 active subscriptions. Growth ($2M–$20M, up to 1,000 subscriptions) and Scale (above $20M, unlimited subscriptions) say pricing on request.

The homepage and the usage product page present real-time usage billing, credits, commits and overages as the product, and state 99.97% uptime. On the price page, usage-based and hybrid pricing, complex usage billing, revenue recognition, advanced reporting and Salesforce start at Growth. Advanced approvals, NetSuite, custom integrations, multi-entity and a dedicated success manager start at Scale.

Dunning is included on every plan. Accounts receivable and Customer intelligence are separate add-ons with no published price.

The homepage says the team quotes the price. In the pricing HTML of 2026-12-11 every plan button goes to `/talk-to-sales`.

Hyperline is not a payment processor. Stripe, Adyen, GoCardless, Mollie and Airwallex charge their own fees outside the 0.7%.

Published Launch formula, ex-tax, while both gates hold and no add-on is bought:

`Invoice_month = 299 + 0.007 × RevenueProcessed_month`

`Invoice_year = 3588 + 0.007 × RevenueProcessed_year`

Above either gate, or for usage billing: `Invoice = OrderForm`, unpublished. The published floor is $299 per month.

## calculator

Status: **lead_form_only**.

Searched: the pricing HTML, `/talk-to-sales`, the homepage FAQ, the privacy-policy Pricing Builder, docs (metering, rate limits, sandbox, import, export), the trust center, site queries for calculator / estimate / quote / order-form PDF, the UsagePricing editorial page, and AWS Marketplace.

The pricing HTML shows $299 and 0.7% as static copy. No price function and no calculator request. Launch, Growth and Scale all link to the demo page. The form was not submitted; its fields render on the client and were not read. It does not return a price, so it cannot be checked against the formula.

Pricing Builder in the privacy policy is a ChatGPT tool that builds a benchmark of the prospect's own pricing and qualifies the lead. It is not a calculator of Hyperline's fee. UsagePricing mentions a calculator on an editorial site; that is not Hyperline's.

## meters

| Meter | What it is | Aggregation | Quota | Rate |
| --- | --- | --- | --- | --- |
| Launch platform fee | $299 per month. No annual price. | unpublished | — | — |
| Revenue processed | 0.7% on Launch. The page does not say invoiced vs collected, gross vs net, tax, credits, refunds, failed payments, or currency. | sum, window unpublished | — | 0.007 per USD |
| Annual revenue band | Eligibility, not a unit price. Launch to $2M, Growth $2M–$20M, Scale above $20M. Unclear if this is total company revenue or revenue through Hyperline. | unpublished | 2,000,000 USD on Launch | no published overage |
| Active subscriptions | Eligibility. Launch 100, Growth 1,000, Scale unlimited. "Active" is undefined (trial, paused, past due). | unpublished | 100 on Launch | no per-subscription price |
| Events ingestion | Technical limit, not a priced unit. 50,000 events / 10 seconds per account, 5,000 per request, then HTTP 429. Higher limits via chat, no price. | sum | 50,000 / 10s | — |
| AR and Customer intelligence | Optional add-ons, same term as the plan unless stated otherwise. Dunning in Launch is a different line. | unpublished | — | unpublished |
| Affiliate plan | Terms §5: an affiliated entity needs its own plan. The contract prevails over annexes, so Scale's multi-entity feature is not by itself a waiver. | unique | 1 plan per entity in the licence | order form |

Hyperline user seats are not a published meter. The terms allow several users on one client account.

## amplification

**Client invoices its own customer.** Chain: agreement → invoice → payment collected or failed → credit note or refund → revenue processed. Which of those steps increments the 0.7% is unpublished. Working hypothesis for billable revenue per dollar of bookings: low 0.85, base 1.0, high 1.2. That range is not measured.

**Client sends usage events.** An event hits the rate limit and has no published per-event price on Launch. It can change Hyperline's bill later only if the invoice it causes is inside revenue processed. Factor per event on the published formula: low 0, base 0, high unknown (a Growth order form might price events).

**Client bills an affiliate.** The terms require one additional plan. Dollar amount is the affiliate's order form. Factor: 1 plan per entity.

## scenarios

All Launch totals are ex-tax list arithmetic. `null` means the price is unpublished. It is not zero.

| Scenario | Volume | Total | Of which platform | Of which 0.7% | Effective on revenue |
| --- | --- | --- | --- | --- | --- |
| low, year | $250k, 20 subscriptions | $5,338 | $3,588 | $1,750 | 2.1352% |
| base, year | $1M, 50 subscriptions | $10,588 | $3,588 | $7,000 | 1.0588% |
| high, year | $2M, 100 subscriptions, both ceilings | $17,588 | $3,588 | $14,000 | 0.8794% |
| threshold | $2,000,001 or 101 subscriptions, Growth | unknown | unknown | 0.7% is not assumed to continue | — |
| stress, one month | $400k in a month still inside the annual gate | $3,099 | $299 | $2,800 | 0.7748% that month |
| year 1 | same as base, subscription list only | $10,588 | $3,588 | $7,000 | add-ons, implementation, tax and processor fees unknown |
| steady, renewal year | price may change after the order-form period | unknown | $3,588 and $7,000 only if the list is unchanged | uplift unknown | — |
| exit | 30 days' notice before term end, no refund of fees already paid | unknown | — | — | data retrieval and reimplementation unknown |

Marginal list cost inside Launch is $0.007 per extra dollar of revenue processed. Ten percent more revenue on the base case ($1.1M) is $11,288, an increment of $700. Doubling $1M to $2M stays on Launch and moves the bill from $10,588 to $17,588. The 0.7% overtakes the $3,588 platform fee once annual revenue processed exceeds $512,571.43. At $0 processed revenue the floor is $3,588 per year.

A month that pushes the year through $2M is the threshold case, not the $3,099 stress case. The terms freeze fees for the order-form period, and the page does not say whether the cliff reprices mid-term.

## tco

Known year-1 list subscription at the base volume: **$10,588 ex-tax**. Everything else investigated is unknown.

- Subscription, required, recurring: the $10,588 formula. Growth and Scale are the order form.
- Add-on subscription, optional: AR and Customer intelligence, price unpublished, same term as the plan.
- Onboarding: the pricing page describes a dedicated team and publishes no fee. Review sites say simple deployments have no setup fee. That sentence is not in the terms.
- Data migration: API import exists; historical invoices do not hit the ledger unless Hyperline replays them. Vendor claims 300+ migrations. No price.
- Integration: QuickBooks, Xero, Pennylane, Zoho, Anrok, Sphere, Attio and HubSpot are on Launch. Salesforce is Growth. NetSuite and custom integrations are Scale. Engineering time is unpriced.
- Partners, required if the client collects cards or direct debit: the payment provider's fee. Anrok or Sphere, if used, bill separately.
- Internal team, content operations, warehouses: client work. Hours were not given, so no internal cost is computed. Warehouses matter when usage billing is in scope; that capability is Growth.
- Compliance: SOC 2 Type II and ISO 27001:2022 are vendor claims. Reports and the DPA are on request. No compliance SKU price.
- Support: priority support is Growth; a dedicated manager and custom SLAs are Scale. No standalone price.
- Exit: access ends; invoices are available for a rolling 12 months during the contract; Hyperline says it is not a legal archive; exports exist before exit; post-termination retrieval is in the unpublished DPA. No refund of fees already paid.

## patterns

- **hidden_proxy_meter.** Revenue processed is the priced variable and is undefined. The revenue band and the subscription count are visible gates that decide whether a public price exists.
- **flow_and_stock.** A flow fee plus two stock gates. The gates have no per-unit price.
- **threshold_cliff.** At $2M or 100 active subscriptions the published formula stops. Nothing says 0.7% continues on Growth. The next visible band is 1,000 subscriptions and $20M.
- **forced_bundle.** Usage billing, revenue recognition, multi-currency and Salesforce require leaving the only published price.
- **renewal_trap.** Auto-renewal for the same term unless written notice 30 days before expiry. Fees non-refundable. After the fee period Hyperline may change prices, with 30 days to leave. Silence accepts amended terms at renewal. On a client breach, fees run to the original end date.
- **pass_through.** Processor fees and, if used, tax-engine fees sit outside Hyperline's percentage.
- **environment_tax.** Sandbox is included. Each affiliate that needs invoices buys its own plan. Multi-entity is a Scale feature with no public price.
- **switching_tax.** Twelve-month rolling invoice access, no archival duty, access ends at termination, DPA on request. Export during the term has no published fee.
- **double_counting.** A hypothesis only: if both the invoice and the collection count, or credit notes do not reduce the base, one commercial outcome is measured twice.

## policy

Strategy: discrimination by revenue band and subscription count; a 0.7% growth tax on Launch; a cheap-looking published entry and a quote for the usage product; volume risk on the customer plus a post-term reprice right; unpublished modules and a plan per affiliate; switching cost in the billing data.

| Criterion | Rating | Why |
| --- | --- | --- |
| transparency | low | Two public numbers, an undefined base, and no price for two plans, both add-ons, implementation or the SLA text. List price is not a deal price. |
| predictability | low | Inside Launch the variable part is linear. The base is undefined, the cliffs end the formula, and the price can change after the initial fee period. |
| controllability | medium | The client chooses volume and gets sandbox included. The client does not write the 0.7% definition, the mid-term cliff rule, or the affiliate rule. |
| value_alignment | medium | A share of processed revenue tracks billing volume for a subscriptions customer. The homepage's usage product is sold on a quote. |
| scalability | low | No public price for the next dollar above $2M, the 101st subscription, or an event. Effective list rate falls from 2.135% at $250k to 0.879% at $2M, then becomes unknown. |
| meter_coupling | high | Flow fee, two stock gates, plan-gated modules, and a plan per entity. |
| contract_risk | high | 30-day auto-renewal, non-refundable fees, reprice right, silence as acceptance, fees through the original end date on breach, French law, liability capped at 12 months of fees. |
| exit_cost | medium | Export during the term is a real path. The 12-month invoice window, the disclaimer of archival, and a non-public DPA leave the cash cost unknown. |

## evidence

Facts: the 2026-12-11 price page; the compare-table gates; CTAs to `/talk-to-sales`; August 2026 terms (ex-tax, non-refundable, fee lock then 30-day exit, auto-renewal, 12-month invoices, affiliate plans, Paris courts); payment orchestration; event rate limit; included sandbox; in-term exports; SOC 2 and ISO claimed with documents on request.

Calculations: the scenario table, the $512,571.43 crossover, the +10% case ($11,288, increment $700), and the $3,588 floor at zero processed revenue.

Inferences: the price page describes what $299 buys; the bands are gates, not unit prices; seats are unpriced; dunning and the AR module are different; no public invoice shows a realized Hyperline fee.

Hypotheses, not facts: UsagePricing's account of a few days in late July 2026 when Launch was a flat $599 (the current page matches the later $299 + 0.7% price; the swing was not checked in an archive); review-site claims of a free simple implementation and a 99.80% contractual SLA; the 0.85/1.0/1.2 revenue factor; any guess about the Growth order form.

Contradictions:

- Homepage and usage page present usage billing as core. The price page places it on Growth and Scale. For what the published price buys, the price page is the applicable source.
- Marketing says 99.97% uptime. A review site says a contractual 99.80% with credits. Annex 2 is listed and not published, so neither number is the proven contractual commitment.

## unknowns

These are unconfirmed conditions and what they can do to the bill. They are not questions waiting on a reply.

- **revenue_processed_definition** (high). The $7,000 variable piece on the base case moves with tax, refunds, credits and failed payments. Closed by an order form that defines the base, the window, FX, credit notes and failed charges.
- **growth_and_scale_price** (high). Above $2M, above 100 subscriptions, or with usage billing, revenue recognition, Salesforce or NetSuite, the whole bill is a quote. Closed by the order form, including whether 0.7% remains.
- **addon_prices** (medium). AR and Customer intelligence can add a recurring fee for the plan term. Closed by a module price list.
- **mid_term_band_crossing** (high). A spike through $2M or the 101st subscription may force Growth, while fees are fixed for the order-form period. Closed by a true-up clause.
- **implementation_fee** (medium). Can be included or a statement of work. Closed by the SOW.
- **sla_credits** (medium). 99.97% is marketing. 99.80% is a review site. Closed by Annex 2.
- **exit_data_retrieval** (high). Post-termination return of invoices and events is in the DPA. Closed by the DPA and an export inventory.
- **renewal_price** (medium). Year 2 can change, with 30 days to leave. Closed by a renewal cap on the order form.
- **vat** (medium). Tax is extra. The rate depends on the client. Closed by the invoice tax clause.
- **realized_deal_price** (medium). $299 + 0.7% is list. No public Hyperline invoice was found. Closed by an executed order form for a comparable volume and date.

## sources

Official, retrieved 2026-12-11:

- [src_home](https://www.hyperline.co/)
- [src_pricing](https://www.hyperline.co/pricing)
- [src_terms](https://www.hyperline.co/terms-and-conditions) (August 2026)
- [src_sales](https://www.hyperline.co/talk-to-sales)
- [src_usage](https://www.hyperline.co/products/usage-based)
- [src_q2c](https://www.hyperline.co/products/platform-capabilities/quote-to-cash)
- [src_privacy](https://www.hyperline.co/privacy-policy)
- [src_security](https://docs.hyperline.co/security)
- [src_trust](https://trust.hyperline.co/documents)
- [src_docs_metering](https://docs.hyperline.co/docs/subscriptions/metering)
- [src_docs_sandbox](https://docs.hyperline.co/docs/getting-started/sandbox)
- [src_docs_ratelimit](https://docs.hyperline.co/developers/rate-limiting)
- [src_docs_import](https://docs.hyperline.co/guides/importing-historical-data)
- [src_docs_export](https://docs.hyperline.co/docs/analytics/automated-exports)
- [src_docs_reports](https://docs.hyperline.co/docs/analytics/reports)

Secondary, not used as the price:

- [src_usagepricing](https://www.usagepricing.com/blueprint/hyperline) (facts checked 2026-12-01)
- [src_orb](https://www.withorb.com/blog/hyperline-pricing) (2026-10-23, competitor)
- [src_qtc](https://quote-to-cash-software.com/reviews/hyperline/) (checked 2026-10-21)
