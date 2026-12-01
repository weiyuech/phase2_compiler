import { fail } from './validation.js'

export async function registerCustomerHandoff(app) {
  app.get('/api/v1/admin/customers/:tenantId/sets/:roomId/handoff', async () => {
    fail(410, '旧摘要接口已停用。管理员请使用本间配置页；获准客户登录后可编辑同一份配置。')
  })
}
