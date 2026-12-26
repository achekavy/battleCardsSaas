GRANT USAGE ON SCHEMA ws TO impact_reader;

CREATE POLICY sales_context_impact ON ws.sales_context FOR SELECT TO impact_reader USING (true);
CREATE POLICY competitor_impact ON ws.competitor FOR SELECT TO impact_reader USING (status = 'active');
CREATE POLICY thesis_link_impact ON ws.thesis_link FOR SELECT TO impact_reader USING (current);
CREATE POLICY topic_gap_impact ON ws.topic_gap FOR SELECT TO impact_reader USING (resolved_at IS NULL);

GRANT SELECT (workspace_id, seller_product_id) ON ws.sales_context TO impact_reader;
GRANT SELECT (workspace_id, id, key, product_id) ON ws.competitor TO impact_reader;
GRANT SELECT (workspace_id, material_key, locator, claim_ids, claim_version_ids, event_ids) ON ws.thesis_link TO impact_reader;
GRANT SELECT (workspace_id, competitor_id, topic, feature, question_ids) ON ws.topic_gap TO impact_reader;
