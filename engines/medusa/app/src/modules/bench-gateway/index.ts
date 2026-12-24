import { ModuleProvider, Modules } from "@medusajs/framework/utils"
import BenchGatewayProvider from "./service"

export default ModuleProvider(Modules.PAYMENT, { services: [BenchGatewayProvider] })
