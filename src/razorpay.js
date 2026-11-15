import crypto from 'node:crypto';
import {config} from './config.js';

const API_BASE_URL = 'https://api.razorpay.com/v1';

export function isConfigured() {
    return Boolean(config.razorpay?.keyId && config.razorpay?.keySecret);
}
function authHeader() {
    const basicAuth = Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString('base64');
    return `Basic ${basicAuth}`;
}
export async function createOrder(amountPaise, receipt, notes ={}) {
    if(!isConfigured())
        throw new Error('Razorpay is not configured');  

    if(!Number.isInteger(amountPaise) || amountPaise <= 0)
        throw new Error('Invalid amount');

    const res = await fetch(`${API_BASE_URL}/orders`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': authHeader()
        },
        body: JSON.stringify({
            amount: amountPaise,
            currency: config.razorpay.currency,
            receipt,
            notes,
            payment_capture: 1
        })
    });
    if(!res.ok)
        throw new Error(`Failed to create order: ${res.statusText}`);
    return await res.json();
}
export function verifyPaymentSignature({order_id, payment_id, signature}) {
    if(!isConfigured())
        throw new Error('Razorpay is not configured');

    const expectedSignature = crypto.createHmac('sha256', config.razorpay.keySecret)
        .update(`${order_id}|${payment_id}`)
        .digest('hex');
        const a = Buffer.from(expectedSignature);
        const b = Buffer.from(signature);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}