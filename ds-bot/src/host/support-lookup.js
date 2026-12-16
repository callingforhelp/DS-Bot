export function mockSupportLookup(records = []) {
  return async ({ customer }) => {
    const record = records.find(item => item.customer.connId === customer.connId && item.customer.chatKey === customer.chatKey)
    return record ? structuredClone({ available: true, ...record }) : { available: false }
  }
}
