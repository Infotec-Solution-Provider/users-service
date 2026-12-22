/** Only the identity travels over this channel. Listeners revalidate their own
 * signed session with users-service, so an old notification cannot restore access. */
export async function notifyOperatorAccessChanged(instance: string, userId: number): Promise<void> {
	const token = process.env["INTERNAL_SERVICE_TOKEN"]?.trim();
	const notify = async (base: string, path: string) => {
		const response = await fetch(base.replace(/\/+$/, "") + path, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...(token ? { "X-Internal-Service-Token": token } : {}) },
			body: JSON.stringify({ instance, userId }),
			redirect: "error",
			signal: AbortSignal.timeout(5000),
		});
		if (!response.ok) throw new Error("Não foi possível notificar o serviço de sessões.");
	};
	const [socket, assistant] = await Promise.allSettled([
		notify(process.env["SOCKET_API_URL"] || "http://127.0.0.1:8004", "/api/ws/internal/operator-access"),
		notify(process.env["AI_API_URL"] || "http://127.0.0.1:8008", "/api/ai/internal/operator-access"),
	]);
	if (assistant.status === "rejected") console.warn("Não foi possível notificar o assistente sobre a alteração do acesso.");
	if (socket.status === "rejected") throw new Error("Não foi possível notificar as sessões conectadas.");
}
