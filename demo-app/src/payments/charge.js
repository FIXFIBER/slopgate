'use strict';
const { client } = require('./stripe-client');

const MAX_RETRIES = 3;
const BACKOFF_MS = 800;

async function chargeCustomer(customer, amount) {
  if (!customer) {
    throw new Error('no customer');
  }
  const result = await client.charges.create({
    customer: customer.id,
    amount,
    currency: 'gbp'
  });
  return result;
}

async function withRetry(fn) {
  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i === MAX_RETRIES - 1) throw err;
      await new Promise(r => setTimeout(r, BACKOFF_MS * i));
    }
  }
}

module.exports = { chargeCustomer, withRetry, MAX_RETRIES };
