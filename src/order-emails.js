import { sendEmail } from "./email.js";;
import {config} from './config.js';


function currency(n) {
    return `$${Number(n || 0).toFixed(2)}`;
}
function itemsBlock(order) {
    return order.items.map((item) => ` * ${item.name}${item.size ? `(${item.size})`:''} x ${item.quantity}`).join('\n');
    
}
function orderUrl(order) {
    return `${config.frontEndUrl}/order-confirmation/${order.id}`;
}
const STATUS_EMAIL_STRATEGIES = {

    paid: (order) => ({
        subject: `Your organickarunadu order ${order.id} is confirmed`,
        body: `
            Hi ${order.address.fullName || 'there'}, \n\n ` +
            `Thanks for your order! We've received it an its confirmed \n\n`+
            `Order ${order.id} \n`+
            `${itemsBlock(order)} \n\n`+
            `Total: ${currency(order.total)} \n\n`+
                `Track your order: ${orderUrl(order)} \n\n`
    }),
            shipped: (order) => ({
 subject: `Your organickarunadu order ${order.id} has shipped`,
        body: `
            Hi ${order.address.fullName || 'there'}, \n\n ` +
            `Good news - your order is on its way \n\n`+
            `Order ${order.id} \n`+
            `${itemsBlock(order)} \n\n`+   
            `shipping to \n`+
            ` ${order.address.line1},${order.address.city}, ${order.address.postalCode},${order.address.country}\n\n`+
             `Track your order: ${orderUrl(order)} \n\n`+
                `-- Organic Karunadu`
    }),
    out_for_delivery: (order) => ({
        subject: `Your organickarunadu order ${order.id} is out for delivery`,
        body: `
            Hi ${order.address.fullName || 'there'}, \n\n ` +
            ` Your order is out for delivery and should arrive today. \n\n`+
            `Order ${order.id} \n`+
            `${itemsBlock(order)} \n\n`+   
             `Track your order: ${orderUrl(order)} \n\n`+
                `-- Organic Karunadu`
    }),
    delivered: (order) => ({
 subject: `Your organickarunadu order ${order.id} was delivered`,
        body: `
            Hi ${order.address.fullName || 'there'}, \n\n ` +
            ` Your order has been delivered. we hope you love it. \n\n`+
            `Order ${order.id} \n`+
            `${itemsBlock(order)} \n\n`+   
             `Questions? Just reply to this email or contact us \n\n`+
                `-- Organic Karunadu`
    })
};
export async function sendOrderStatusEmail(order, toEmail) {
    if(!toEmail || !order) return false;
    const strategy = STATUS_EMAIL_STRATEGIES[order.status];
    if(!strategy) return false;
    const {subject, body} = strategy(order);
    return sendEmail({ to: toEmail, subject, text: body });
}
export const EMAIL_STRATEGIES = Object.keys(STATUS_EMAIL_STRATEGIES);