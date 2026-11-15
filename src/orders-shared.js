import {query, queryOne } from './db.js';
import { toOrder} from './mapper.js';
import {round2} from './util.js';
export const FREE_DELIVERY_THRESHOLD = 100;
export const DELIVERY_CHARGE = 10;
export const STATUSES = ['pending'
    , 'confirmed'
    , 'shipped'
    , 'out for delivery'
    , 'delivered'
    , 'cancelled'
];
const COUPON_CODES = [{
    code: 'WELCOME10',
    discount: 10
}, {
    code: 'SUMMER15',
    discount: 15
}];

export function computeTotals(items, couponCode) {
    return computeTotal(items, couponCode);
}
export function getCouponCode(code) {
    if(!code)
        return null;

    return COUPON_CODES.find(c => c.code.toLowerCase() === String(code).trim().toLowerCase());
}
export function computeTotal(items, couponCode) {
    const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    let discount = 0;
    const coupon = getCouponCode(couponCode);
    if(coupon)
        discount = (subtotal * coupon.discount) / 100;


    const totalBeforeDelivery = subtotal - discount;
    const deliveryCharge = totalBeforeDelivery >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_CHARGE;
    const total = totalBeforeDelivery + deliveryCharge;

    return {
        subtotal: round2(subtotal),
        discount: round2(discount),
        totalBeforeDelivery: round2(totalBeforeDelivery),
        deliveryCharge: round2(deliveryCharge),
        total: round2(total),
        couponValid: !!coupon,
        shipping: round2(deliveryCharge)
    }
}
export async function loadOrder(id) {
    const row = await queryOne('SELECT * FROM orders WHERE id = ?', [id]);
    if(!row)
        return null;

    const items = await query('SELECT * FROM order_items WHERE order_id = ?', [id]);
    return toOrder(row, items);
}