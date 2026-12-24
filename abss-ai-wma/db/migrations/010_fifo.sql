-- AWM · FIFO: stock knows when it really arrived, and keeps knowing it when it moves.

BEGIN;
SET search_path = awm, public;

-- When the goods on an opening count arrived; NULL = not known, taken as the day the count is confirmed.
ALTER TABLE opening_count_lines ADD COLUMN received_date date;

-- As in 003, plus p_received_at. Goods taken out of a cell bring their received time (and expiry date) along to the
-- next one; where they join a balance that is already there, the older time stands.
DROP FUNCTION post_stock_movement(uuid, text, uuid, numeric, text, uuid, uuid, text, text, date, uuid, text, text, text, text);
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
  p_actor          text    DEFAULT NULL,
  p_received_at    timestamptz DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_factor   numeric;
  v_base     numeric;
  v_status   text;
  v_id       uuid;
  v_received timestamptz := p_received_at;
  v_expiry   date := p_expiry_date;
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
       AND qty - qty_reserved >= v_base
    RETURNING coalesce(p_received_at, received_at), coalesce(p_expiry_date, expiry_date) INTO v_received, v_expiry;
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
                           expiry_date, stock_status, qty, received_at)
    VALUES (p_warehouse_id, p_to_location, p_product_id, p_handling_unit, coalesce(p_lot_no, ''),
            coalesce(p_serial_no, ''), v_expiry, p_to_status, v_base, coalesce(v_received, now()))
    ON CONFLICT ON CONSTRAINT inventory_balance_key DO UPDATE
       SET qty = inventory.qty + EXCLUDED.qty,
           expiry_date = coalesce(inventory.expiry_date, EXCLUDED.expiry_date),
           received_at = least(inventory.received_at, EXCLUDED.received_at),
           row_version = inventory.row_version + 1;
    IF p_handling_unit IS NOT NULL THEN
      UPDATE handling_units SET location_id = p_to_location WHERE id = p_handling_unit;
    END IF;
  END IF;

  INSERT INTO stock_movements (warehouse_id, movement_type, product_id, handling_unit_id, lot_no, serial_no,
                               expiry_date, from_location_id, to_location_id, from_status, to_status,
                               qty, uom, qty_base, ref_doc, actor)
  VALUES (p_warehouse_id, p_type, p_product_id, p_handling_unit, coalesce(p_lot_no, ''), coalesce(p_serial_no, ''),
          v_expiry, p_from_location, p_to_location,
          CASE WHEN p_from_location IS NOT NULL THEN p_from_status END,
          CASE WHEN p_to_location   IS NOT NULL THEN p_to_status   END,
          p_qty, p_uom, v_base, p_ref_doc, p_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
GRANT EXECUTE ON FUNCTION post_stock_movement TO awm_app;

COMMIT;
