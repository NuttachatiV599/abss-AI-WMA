-- AWM · stock posting and occupancy
-- post_stock_movement() is the only writer of inventory: one ledger row + one balance change, atomically.

BEGIN;
SET search_path = awm, public;

CREATE FUNCTION post_stock_movement(
  p_warehouse_id   uuid,
  p_type           text,
  p_product_id     uuid,
  p_qty            numeric,
  p_uom            text,
  p_from_location  uuid    DEFAULT NULL,
  p_to_location    uuid    DEFAULT NULL,
  p_lot_no         text    DEFAULT '',
  p_serial_no      text    DEFAULT '',
  p_expiry_date    date    DEFAULT NULL,
  p_handling_unit  uuid    DEFAULT NULL,
  p_from_status    text    DEFAULT 'good',
  p_to_status      text    DEFAULT 'good',
  p_ref_doc        text    DEFAULT NULL,
  p_actor          text    DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_factor   numeric;
  v_base     numeric;
  v_status   text;
  v_id       uuid;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'qty must be > 0' USING ERRCODE = 'check_violation';
  END IF;

  -- unit conversion to the product's base unit
  SELECT CASE WHEN p.base_uom = p_uom THEN 1 ELSE u.factor_to_base END
    INTO v_factor
    FROM products p
    LEFT JOIN product_uoms u ON u.product_id = p.id AND u.uom = p_uom
   WHERE p.id = p_product_id;
  IF v_factor IS NULL THEN
    RAISE EXCEPTION 'unknown unit % for product %', p_uom, p_product_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  v_base := p_qty * v_factor;

  -- take out of the source balance
  IF p_from_location IS NOT NULL THEN
    UPDATE inventory
       SET qty = qty - v_base, row_version = row_version + 1
     WHERE location_id = p_from_location AND product_id = p_product_id
       AND handling_unit_id IS NOT DISTINCT FROM p_handling_unit
       AND lot_no = coalesce(p_lot_no, '') AND serial_no = coalesce(p_serial_no, '')
       AND stock_status = p_from_status
       AND qty - qty_reserved >= v_base;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'insufficient free stock at location % for product %', p_from_location, p_product_id
        USING ERRCODE = 'check_violation';
    END IF;
    DELETE FROM inventory
     WHERE location_id = p_from_location AND product_id = p_product_id
       AND handling_unit_id IS NOT DISTINCT FROM p_handling_unit
       AND lot_no = coalesce(p_lot_no, '') AND serial_no = coalesce(p_serial_no, '')
       AND stock_status = p_from_status
       AND qty = 0 AND qty_reserved = 0;
  END IF;

  -- put into the target balance
  IF p_to_location IS NOT NULL THEN
    SELECT status INTO v_status FROM locations WHERE id = p_to_location;
    IF v_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'location % is not active (%)', p_to_location, coalesce(v_status, 'missing')
        USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO inventory (warehouse_id, location_id, product_id, handling_unit_id, lot_no, serial_no,
                           expiry_date, stock_status, qty)
    VALUES (p_warehouse_id, p_to_location, p_product_id, p_handling_unit, coalesce(p_lot_no, ''),
            coalesce(p_serial_no, ''), p_expiry_date, p_to_status, v_base)
    ON CONFLICT ON CONSTRAINT inventory_balance_key DO UPDATE
       SET qty = inventory.qty + EXCLUDED.qty,
           expiry_date = coalesce(inventory.expiry_date, EXCLUDED.expiry_date),
           row_version = inventory.row_version + 1;
    IF p_handling_unit IS NOT NULL THEN
      UPDATE handling_units SET location_id = p_to_location WHERE id = p_handling_unit;
    END IF;
  END IF;

  INSERT INTO stock_movements (warehouse_id, movement_type, product_id, handling_unit_id, lot_no, serial_no,
                               expiry_date, from_location_id, to_location_id, from_status, to_status,
                               qty, uom, qty_base, ref_doc, actor)
  VALUES (p_warehouse_id, p_type, p_product_id, p_handling_unit, coalesce(p_lot_no, ''), coalesce(p_serial_no, ''),
          p_expiry_date, p_from_location, p_to_location,
          CASE WHEN p_from_location IS NOT NULL THEN p_from_status END,
          CASE WHEN p_to_location   IS NOT NULL THEN p_to_status   END,
          p_qty, p_uom, v_base, p_ref_doc, p_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- How full each live location is, in the location's own capacity unit (mixed SKUs summed).
-- "unknown" = a SKU in the cell has no conversion to the capacity unit.
CREATE VIEW v_location_occupancy WITH (security_invoker = true) AS
SELECT l.id AS location_id,
       l.warehouse_id,
       l.code,
       l.capacity_qty,
       l.capacity_uom,
       count(DISTINCT i.product_id)                              AS sku_count,
       coalesce(sum(i.qty / conv.factor), 0)                     AS qty_in_capacity_uom,
       CASE
         WHEN count(i.id) = 0                                    THEN 'empty'
         WHEN l.capacity_qty IS NULL OR bool_or(conv.factor IS NULL) THEN 'unknown'
         WHEN sum(i.qty / conv.factor) > l.capacity_qty          THEN 'over'
         WHEN sum(i.qty / conv.factor) = l.capacity_qty          THEN 'full'
         ELSE 'partial'
       END                                                       AS occupancy
  FROM locations l
  LEFT JOIN inventory i ON i.location_id = l.id
  LEFT JOIN products  p ON p.id = i.product_id
  LEFT JOIN LATERAL (
         SELECT CASE WHEN p.base_uom = l.capacity_uom THEN 1::numeric
                     ELSE (SELECT u.factor_to_base FROM product_uoms u
                            WHERE u.product_id = p.id AND u.uom = l.capacity_uom) END AS factor
       ) conv ON true
 WHERE l.status <> 'retired'
 GROUP BY l.id;

GRANT EXECUTE ON FUNCTION post_stock_movement TO awm_app;
GRANT SELECT ON v_location_occupancy TO awm_app;

COMMIT;
