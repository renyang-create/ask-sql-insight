INSERT INTO customers (id, name, region) VALUES
    (1, '北京科技', '华北'), (2, '上海零售', '华东'),
    (3, '深圳制造', '华南'), (4, '成都贸易', '华西');

INSERT INTO products (id, name, category) VALUES
    (1, '无线耳机', '数码'), (2, '机械键盘', '数码'),
    (3, '办公椅', '办公'), (4, '保温杯', '日用');

-- Dates are the order's local business date, including for fully refunded orders.
INSERT INTO orders (id, customer_id, order_date, status, total_cents) VALUES
    (1, 1, '2025-01-01', 'completed', 79800),
    (2, 2, '2025-01-31', 'completed', 49900),
    (3, 3, '2025-01-20', 'refunded', 29900),
    (4, 1, '2025-02-01', 'completed', 89900),
    (5, 4, '2025-02-14', 'completed', 15800),
    (6, 2, '2025-02-21', 'cancelled', 49900),
    (7, 3, '2025-03-02', 'completed', 99800),
    (8, 1, '2025-03-18', 'completed', 29900),
    (9, 4, '2024-12-31', 'completed', 9990),
    (10, 2, '2025-04-01', 'refunded', 7900);

INSERT INTO order_items (order_id, product_id, quantity, unit_cents) VALUES
    (1, 1, 1, 29900), (1, 2, 1, 49900), (2, 2, 1, 49900),
    (3, 1, 1, 29900), (4, 3, 1, 89900), (5, 4, 2, 7900),
    (6, 2, 1, 49900), (7, 2, 2, 49900), (8, 1, 1, 29900),
    (9, 4, 2, 4995), (10, 4, 1, 7900);
