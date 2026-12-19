import { routeAgentRequest } from "agents";
import { CooldownAgent, type CooldownEnv } from "./agent/cooldown-agent";
import { CooldownWorkflow } from "./workflows/cooldown-workflow";

export { CooldownAgent, CooldownWorkflow };

export default {
  async fetch(request: Request, env: CooldownEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/meta") {
      return Response.json({
        app: "cf_ai_cooldown",
        stage: 2,
        codingModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        toneModel: "@cf/meta/llama-3.2-3b-instruct",
        disclaimer: "Measures conversation signals, not emotions.",
      });
    }

    const agentResponse = await routeAgentRequest(request, env);
    if (agentResponse) {
      return agentResponse;
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<CooldownEnv>;
