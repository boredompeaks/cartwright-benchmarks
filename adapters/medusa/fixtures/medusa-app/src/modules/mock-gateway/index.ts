import { ModuleProvider, Modules } from "@medusajs/framework/utils"

import MockGatewayPaymentProviderService from "./service"

// Benchmark-only payment provider registered in medusa-config.ts as
// `{ resolve: "./src/modules/mock-gateway", id: "gateway" }`, which makes the
// provider id `pp_mock-gateway_gateway`.
export default ModuleProvider(Modules.PAYMENT, {
  services: [MockGatewayPaymentProviderService],
})
