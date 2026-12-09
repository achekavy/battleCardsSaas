# Customer.io

> Fictional training data. Not real facts.

## 1. Overview

Customer.io is an event-driven messaging platform: email, SMS, push and in-app messages, triggered by what people do in a product or store. API-first and loved by developers. About 7,000 companies, mostly SaaS, media and marketplaces; ecommerce is a minority. Positions itself as "the automation platform for data-driven messaging". Self-serve signup, plus sales for larger plans.

## 2. When we win and when we lose

**We win:** online stores on Shopify or Magento, marketing teams without developers, stores that need loyalty and recommendations out of the box.

**They win:** product and engineering-led companies (SaaS, apps, marketplaces) with a developer who owns messaging, teams that need in-app messages, teams that want to build custom logic on top of their own data warehouse.

## 3. Their strengths and how to answer

- **Flexible events and API.** Any event and attribute can drive a campaign. Answer: great if you have developers; ask who will maintain it. Ours arrives ready-made from Shopify and Magento.
- **Data pipelines and warehouse sync.** Reads from and writes to a warehouse like Snowflake. Answer: we have a daily BigQuery export and API, no native Snowflake; ask if a warehouse is a must.
- **In-app messages.** Answer: our channels are email, SMS and push; ask how often they would use in-app messages in a store.
- **Security on par with us.** SOC 2 Type II, GDPR, data centers in the EU and the US, SSO on Premium. Answer: we match it (SOC 2 Type II, GDPR, EU or US hosting, SSO on Scale); do not argue, move on.
- **Developer reputation.** Answer: do not argue with engineers' taste; ask who in the team will build and own the flows.

## 4. Their weaknesses

- Not built for ecommerce: no built-in loyalty program, no product recommendations, no ready-made ecommerce segments.
- Needs developers to send events; marketers depend on engineers for new triggers. Typical launch 4–8 weeks.
- Shopify integration covers customers and orders; rich product and cart events need developer work. Magento works only through API, custom.
- Billed by profiles, including people who unsubscribed; email sends over the plan allowance, SMS and WhatsApp are billed separately.
- Support on the lower plan is email only, replies in 1–2 business days. Priority support and a Slack channel start at Premium; a dedicated manager only on custom plans.

## 5. Pricing and payment model

Essentials plan priced by number of profiles: about $100/month at 5,000, about $500 at 25,000, about $1,500 at 100,000. Premium from about $1,000/month, with higher limits and priority support. Email sends beyond the allowance are billed extra; SMS and WhatsApp are billed by usage. Billed monthly or annually. Retenso: $299/month at 5,000, $799 at 25,000, $1,900 at 100,000; unlimited emails; loyalty included on Growth and Scale.

## 6. Feature comparison

| Feature | Retenso | Customer.io |
|---|---|---|
| Unified profiles | Yes | Yes |
| Real-time segmentation | Yes, ready-made ecommerce segments | Yes, built by you |
| Email, SMS, push | Yes | Yes, plus in-app and WhatsApp |
| Custom events and API | REST API, webhooks, Zapier | Very flexible |
| Warehouse sync | Daily BigQuery export | Native, two-way (Snowflake, others) |
| Loyalty program | Built in (Growth, Scale) | No |
| Product recommendations | Email and on site | No |
| Native Shopify | Yes, two-way | Basic (customers, orders) |
| Native Magento | Yes | No, API only |
| Marketers launch without engineers | Yes | Limited |

## 7. Traps

- "Who on your team will send the events and keep them working?"
- "How long until your first flow, counting the developer's time?"
- "Do you have a loyalty program today, and how will you build it?"
- "Does the price count unsubscribed contacts and extra email sends?"
- "Are you on Magento? How would the data get in?"

## 8. Customer stories

- **Pixel & Paws** (Shopify, pet supplies, 18k contacts) moved from Customer.io. Reason for leaving: not stated in the Retenso brief. With Retenso: a marketing team of two now runs all campaigns without engineers.

Only one story: the Retenso brief has no other customer who came from Customer.io.

## 9. Sources and check date

Checked 2026-12-09.
- Pricing: https://example.com/customerio-pricing (public)
- Features and channels: https://example.com/customerio-features (public)
- Integrations and data pipelines: https://example.com/customerio-integrations (public)
- Security: https://example.com/customerio-security (public)
- Support plans: https://example.com/customerio-support (public)
- Company and customers: https://example.com/customerio-about (public)
