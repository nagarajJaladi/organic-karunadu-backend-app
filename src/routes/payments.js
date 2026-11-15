import {Router} from 'express';
import {queryOne, withTransaction} from '../db.js'; 
import {config} from '../config.js';
import {asyncHandler, HttpError} from '../util.js';
import {requireAuth} from '../auth-middleware.js';
import {computeTotals, loadOrder} from '../orders-shared.js';
import {createOrder as createRazorpayOrder, verifyPaymentSignature as verifySignature, isConfigured} from '../razorpay.js';
import {sendOrderStatusEmail} from '../order-emails.js';
export const paymentsRouter = Router();

paymentsRouter.post('/create-order', requireAuth, asyncHandler(async (req, res) => {
    if(!isConfigured())
        throw new Error('Razorpay is not configured');

    const {items,address, couponCode} = req.body || {};
    if(!Array.isArray(items) || items.length === 0)
        throw new Error('No items in the order');

    const totals = computeTotals(items, couponCode);
    if(totals.total <= 0)
        throw new Error('Invalid total amount');
    const amountPaise = Math.round(totals.total * 100);
    const id = `order_${Date.now()}`;
    const createdAt = new Date().toISOString();
    const razorpayOrder = await createRazorpayOrder(amountPaise, id, { userId: req.user.id, createdAt });
    const normalizedItems = items.map((item) => ({
        productId: item.productId,
        name: item.name,
        quantity: Number(item.quantity),
        price: Number(item.price)  ,
        size: item.size

    }));
    await withTransaction(async (conn) => {
        await conn.query(
            'INSERT INTO orders (id, user_id, subtotal,discount,shipping,total, coupon_code,status, addr_full_name, addr_line1, addr_city, addr_postal_code, addr_country, addr_phone,razor_pay_order_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [id, req.user.id, totals.subtotal, totals.discount, totals.shipping, totals.total, couponCode || null, 'pending', address.addr_full_name, address.addr_line1, address.addr_city, address.addr_postal_code, address.addr_country, address.addr_phone, razorpayOrder.id,    createdAt]
        );
        for (const item of normalizedItems) {
            await conn.query(
                'INSERT INTO order_items (order_id, product_id, name, quantity, price, size) VALUES (?, ?, ?, ?, ?, ?)',
                [id, item.productId, item.name, item.quantity, item.price, item.size]
            );
        }
    });
    res.status(201).json({ orderId: id, razorpayOrderId: razorpayOrder.id,
        amount: amountPaise,
        currency:config.razorpay.currency,
        keyId: config.razorpay.keyId,
        prefill: {
            name: address.addr_full_name,
            email: req.user.email,
            contact: address.addr_phone
        }
    });

}));
paymentsRouter.post('/verify', requireAuth, asyncHandler(async (req, res) => {
    const {orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature} = req.body || {};

    const order = await getOrderById(orderId);
    if(!order)
        throw new Error('Order not found');

    if(order.user_id !== req.user.id)
        throw new Error('Unauthorized');
    if(order.razor_pay_order_id !== razorpayOrderId)
        throw new Error('Invalid Razorpay order ID');

    if(order.status !== 'pending')
        return res.json(await loadOrderById(orderId));

    const isValid = verifyRazorpaySignature({
        razorpayOrderId,
        razorpayPaymentId,
        signature: razorpaySignature
    }, config.razorpay.keySecret);

    if(!isValid)
        throw new Error('Invalid Razorpay signature');

    await withTransaction(async (conn) => {
        const items = await conn.query(
            'SELECT * FROM order_items WHERE order_id = ?',
            [orderId]
        );
        await conn.query(
            'UPDATE orders SET status = ? WHERE id = ?',
            ['paid', orderId]
        );
        for (const item of items) {
            if(item.size) {
                await conn.query(
                    `UPDATE products SET varients = ( SELECT json_agg(
                     CASE WHEN v->>'size' = ? THEN json_build_object('size', v->>'size', 'stock', (v->>'stock')::int - ?) ELSE v END
                     FROM json_array_elements(varients) AS v
                     ) WHERE id = ?`,
                    [item.size, item.quantity, item.product_id] 
                );
            } else {
                await conn.query(
                    'UPDATE products SET stock = stock - ? WHERE id = ?',
                    [item.quantity, item.product_id]
                );
            }
        }
    });
    const finalized = await loadOrderById(orderId);
    await sendOrderConfirmationEmail(req.user.email, finalized);

    res.status(200).json(finalized);
}));