import { Router } from 'express';
import { withTransaction, queryOne } from '../db.js';
import { requireAuth } from '../auth-middleware.js';
import { asyncHandler, HttpError, round2 } from '../util.js';
import { config } from '../config.js';
import { createOrder as createRazorpayOrder, verifyPaymentSignature, isConfigured } from '../razorpay.js';
import { sendOrderStatusEmail } from '../order-emails.js';
import { computeTotals, deliveryTerms, loadOrder } from './orders.js';
import { assertServiceablePincode } from './delivery.js';

export const paymentsRouter = Router();

// Prices and stock are always taken from the database, never from the client.
async function priceItems(items) {
    const priced = [];
    for (const item of items) {
        const productId = item.product ? item.product.id : item.productId;
        const quantity = Number(item.quantity);
        if (!Number.isInteger(quantity) || quantity <= 0) {
            throw new HttpError(400, 'Item quantity must be a positive integer');
        }
        const product = await queryOne('SELECT id, name, price, stock, varients FROM products WHERE id = $1', [productId]);
        if (!product) throw new HttpError(404, 'Product not found');
        const size = String(item.size ?? '').trim();
        const variants = Array.isArray(product.varients) ? product.varients : [];
        const variant = size ? variants.find((v) => v.size === size) : null;
        if (size && !variant) throw new HttpError(400, `Unknown product size: ${size}`);
        const stock = Number(variant ? variant.stock : product.stock);
        if (quantity > stock) {
            throw new HttpError(409, `Insufficient stock for ${product.name}${size ? ` (${size})` : ''}`);
        }
        priced.push({
            productId: product.id, name: product.name,
            price: Number(variant ? variant.price : product.price), quantity, size
        });
    }
    return priced;
}

paymentsRouter.post('/create-order', requireAuth, asyncHandler(async (req, res) => {
    if (!isConfigured()) throw new HttpError(503, 'Online payments are not configured');
    const { items, address, couponCode } = req.body || {};
    if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'items must be a non-empty array');
    if (!address) throw new HttpError(400, 'Address is required');

    const customer = await queryOne('SELECT name, email FROM users WHERE id = $1', [req.user.id]);
    if (!customer) throw new HttpError(401, 'User account no longer exists');

    const pincodeRow = await assertServiceablePincode(address.postalCode);
    const priced = await priceItems(items);
    const totals = computeTotals(priced, couponCode, deliveryTerms(pincodeRow));
    if (totals.total <= 0) throw new HttpError(400, 'Order total must be greater than zero');

    const id = `ORD-${Date.now()}`;
    const amountPaise = Math.round(totals.total * 100);
    const razorpayOrder = await createRazorpayOrder(amountPaise, id, { orderId: id, userId: req.user.id });

    const addr = {
        fullName: String(address.fullName ?? '').trim(),
        line1: String(address.line1 ?? '').trim(),
        city: String(address.city ?? '').trim(),
        postalCode: String(address.postalCode ?? '').trim(),
        country: String(address.country ?? '').trim(),
        phone: String(address.phone ?? '').trim()
    };

    await withTransaction(async (tx) => {
        await tx.exec(`INSERT INTO orders (
            id, order_number, user_id, customer_name, mobile_number, customer_email, shipping_address,
            subtotal, discount, shipping, total, coupon_code, status, payment_method, payment_status,
            addr_full_name, addr_line1, addr_city, addr_postal_code, addr_country, addr_phone, razorpay_order_id
        ) VALUES ($1, $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, 'placed', 'razorpay', 'pending',
            $12, $13, $14, $15, $16, $17, $18)`, [
            id, req.user.id, addr.fullName || customer.name, addr.phone, customer.email, JSON.stringify(addr),
            totals.subtotal, totals.discount, totals.shipping, totals.total, totals.couponValid ? couponCode : null,
            addr.fullName, addr.line1, addr.city, addr.postalCode, addr.country, addr.phone, razorpayOrder.id
        ]);
        await tx.exec(
            `INSERT INTO order_status_history (order_id, old_status, new_status, changed_by, remarks)
             VALUES ($1, NULL, 'placed', $2, 'Order created, awaiting online payment')`, [id, req.user.id]);
        for (const item of priced) {
            await tx.exec(
                `INSERT INTO order_items (order_id, product_id, name, price, quantity, size, product_name, unit_price, subtotal)
                 VALUES ($1, $2, $3, $4, $5, $6, $3, $4, $7)`,
                [id, item.productId, item.name, item.price, item.quantity, item.size, round2(item.price * item.quantity)]);
        }
    });

    res.status(201).json({
        orderId: id,
        razorpayOrderId: razorpayOrder.id,
        amount: amountPaise,
        currency: config.razorpay.currency || 'INR',
        keyId: config.razorpay.keyId,
        prefill: { name: addr.fullName || customer.name, email: customer.email, contact: addr.phone }
    });
}));

paymentsRouter.post('/verify', requireAuth, asyncHandler(async (req, res) => {
    const { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body || {};
    if ([orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature].some((v) => typeof v !== 'string' || !v)) {
        throw new HttpError(400, 'Missing payment details');
    }
    const order = await queryOne(
        'SELECT id, user_id, payment_status, razorpay_order_id FROM orders WHERE id = $1', [orderId]);
    if (!order || order.user_id !== req.user.id) throw new HttpError(404, 'Order not found');
    if (order.razorpay_order_id !== razorpayOrderId) throw new HttpError(400, 'Razorpay order mismatch');
    if (order.payment_status === 'paid') return res.json(await loadOrder(orderId));

    if (!verifyPaymentSignature({ order_id: razorpayOrderId, payment_id: razorpayPaymentId, signature: razorpaySignature })) {
        throw new HttpError(400, 'Invalid payment signature');
    }

    const newlyPaid = await withTransaction(async (tx) => {
        const locked = await tx.one('SELECT payment_status FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
        if (locked.payment_status === 'paid') return false;
        const items = await tx.query('SELECT product_id, quantity, size FROM order_items WHERE order_id = $1', [orderId]);
        for (const item of items) {
            const product = await tx.one('SELECT stock, varients FROM products WHERE id = $1 FOR UPDATE', [item.product_id]);
            if (!product) continue;
            const variants = Array.isArray(product.varients) ? [...product.varients] : [];
            const index = item.size ? variants.findIndex((v) => v.size === item.size) : -1;
            if (index >= 0) {
                variants[index] = { ...variants[index], stock: Math.max(0, Number(variants[index].stock) - item.quantity) };
                await tx.exec('UPDATE products SET varients = $1::jsonb WHERE id = $2', [JSON.stringify(variants), item.product_id]);
            } else {
                await tx.exec('UPDATE products SET stock = GREATEST(0, stock - $1) WHERE id = $2', [item.quantity, item.product_id]);
            }
        }
        await tx.exec(
            `UPDATE orders SET payment_status = 'paid', razorpay_payment_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
            [razorpayPaymentId, orderId]);
        return true;
    });

    const finalOrder = await loadOrder(orderId);
    if (newlyPaid) {
        sendOrderStatusEmail({ ...finalOrder, status: 'paid' }, finalOrder.customerEmail)
            .catch((error) => console.error('Order confirmation email failed:', error.message));
    }
    res.json(finalOrder);
}));
