-- expected: select-into-without-exception, select-into-in-loop
-- ctx: ords
DECLARE
    p_customer_id NUMBER;
    p_token       VARCHAR2(100);
    l_next_date   VARCHAR2(50);
BEGIN
    p_token := SUBSTR(:Authorization, 8);

    SELECT customer_id INTO p_customer_id FROM api_sessions WHERE access_token = p_token;

    APEX_JSON.OPEN_ARRAY;
    FOR x IN (
        SELECT
            o.order_id, o.reference, o.quantity, o.unit_price, o.status, o.product_id,
            p.product_name, c.first_name || ' ' || c.last_name AS customer_name,
            decode(o.unit_code, null, 'unit', (select label from units where id = o.unit_code)) as unit_label
        FROM
            orders o, products p, customers c
            where p.product_id = o.product_id
            and o.customer_id = p_customer_id
            and c.customer_id = o.customer_id
            and o.product_id = :product_id
            and nvl(o.cancelled, 0) != 1
           order by p.product_name ASC
    )
    LOOP

WITH days AS
        (SELECT LEVEL d FROM DUAL CONNECT BY LEVEL <= 60)

       SELECT to_char(nvl(min(SYSDATE + d), SYSDATE + 1), 'DD-MON-RR') INTO l_next_date
       FROM shipping_rules, days
       WHERE rule_product_id = x.product_id
       AND d >= nvl(min_delay, 0)
       AND weekdays like '%' || shipping_pkg.weekday_name(sysdate, d, 'en') || '%';

        APEX_JSON.OPEN_OBJECT;
            APEX_JSON.WRITE('id', x.ORDER_ID);
            APEX_JSON.WRITE('reference', x.REFERENCE);
            APEX_JSON.WRITE('product', x.PRODUCT_NAME);
            APEX_JSON.WRITE('quantity', x.QUANTITY);
            APEX_JSON.WRITE('unit_price', x.UNIT_PRICE);
            APEX_JSON.WRITE('status', x.STATUS);
            APEX_JSON.OPEN_OBJECT('additionalInfo');
                APEX_JSON.WRITE('customer_name', x.customer_name);
                APEX_JSON.WRITE('unit_label', x.unit_label);
                APEX_JSON.WRITE('next_shipping', l_next_date);
        APEX_JSON.CLOSE_OBJECT;
        APEX_JSON.CLOSE_OBJECT;
    END LOOP;
    APEX_JSON.CLOSE_ARRAY;
    :status := 200;
END;
