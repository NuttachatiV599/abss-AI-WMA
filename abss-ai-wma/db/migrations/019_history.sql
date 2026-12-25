-- AWM · one history of who changed what. The ledger (stock_movements) and audit_log stay the only two sources, both
-- append-only for awm_app; this file lets them be read as one timeline, by warehouse and by time.

BEGIN;
SET search_path = awm, public;

-- An email may have 254 characters; a longer one than 80 used to make the change itself fail.
ALTER TABLE audit_log       ALTER COLUMN actor TYPE varchar(254);
ALTER TABLE stock_movements ALTER COLUMN actor TYPE varchar(254);

-- NULL = the whole company: products, templates, carriers, sites, people. Not a foreign key: history outlives what it is about.
ALTER TABLE audit_log ADD COLUMN warehouse_id uuid;

CREATE FUNCTION audit_warehouse(p_entity text, p_id uuid) RETURNS uuid
LANGUAGE sql STABLE SET search_path = awm, public AS $$
  SELECT CASE p_entity
    WHEN 'warehouse'      THEN p_id
    WHEN 'location'       THEN (SELECT warehouse_id FROM locations       WHERE id = p_id)
    WHEN 'layout'         THEN (SELECT warehouse_id FROM layouts         WHERE id = p_id)
    WHEN 'zone'           THEN (SELECT warehouse_id FROM zones           WHERE id = p_id)
    WHEN 'opening_count'  THEN (SELECT warehouse_id FROM opening_counts  WHERE id = p_id)
    WHEN 'cycle_count'    THEN (SELECT warehouse_id FROM cycle_counts    WHERE id = p_id)
    WHEN 'purchase_order' THEN (SELECT warehouse_id FROM purchase_orders WHERE id = p_id)
    WHEN 'pick_order'     THEN (SELECT warehouse_id FROM pick_orders     WHERE id = p_id)
    WHEN 'packing'        THEN (SELECT warehouse_id FROM pick_orders     WHERE id = p_id)
    WHEN 'pick_round'     THEN (SELECT warehouse_id FROM pick_rounds     WHERE id = p_id)
    WHEN 'shipment'       THEN (SELECT warehouse_id FROM shipments       WHERE id = p_id)
  END
$$;
GRANT EXECUTE ON FUNCTION audit_warehouse(text, uuid) TO awm_app;

-- Filled here and not by each writer, so none can forget it.
CREATE FUNCTION audit_log_place() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.warehouse_id := coalesce(NEW.warehouse_id, awm.audit_warehouse(NEW.entity, NEW.entity_id));
  RETURN NEW;
END $$;
CREATE TRIGGER audit_log_place BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_place();

-- What was written before today. The owner goes through RLS too, so one company at a time.
DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    UPDATE audit_log SET warehouse_id = audit_warehouse(entity, entity_id) WHERE tenant_id = t;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;

CREATE INDEX ON audit_log       (tenant_id, at DESC);
CREATE INDEX ON stock_movements (tenant_id, created_at DESC);

COMMIT;
