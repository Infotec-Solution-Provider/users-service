import { Request, Response, Router } from "express";
import onlineSessionsService from "../services/online-sessions.service";
import { BadRequestError, UnauthenticatedError } from "@rgranatodutra/http-errors";

class OnlineSessionsController {
	public readonly router: Router;

	constructor() {
		this.router = Router();
		this.router.get("/online-sessions", this.getSessions);
		this.router.post("/online-sessions", this.initSession);
		this.router.delete("/online-sessions", this.finishSession);
	}

	private async getSessions(req: Request, res: Response) {
		const instance = req.query["instance"];

		if (!instance || typeof instance !== "string") {
			throw new BadRequestError("Instance not provided or invalid");
		}

		const sessions = onlineSessionsService.getSessionsByInstance(instance);

		res.status(200).json({
			message: "Online sessions retrieved successfully",
			// Distribution checks the array length. Keep bearer credentials in memory only.
			data: sessions.filter((s) => s.isOnline()).map(({ data, isPaused, onlineTokens }) => ({
				data, isPaused, onlineTokens: onlineTokens.map(() => "online"),
			})),
		});
	}

	private async initSession(req: Request, res: Response) {
		const token = req.headers.authorization?.replace("Bearer ", "");

		if (!token) {
			throw new UnauthenticatedError("Token not provided");
		}

		await onlineSessionsService.addTokenToSession(token);

		res.status(200).json({ message: "Token added successfully" });
	}

	private async finishSession(req: Request, res: Response) {
		const token = req.headers.authorization?.replace("Bearer ", "");

		if (!token) {
			throw new UnauthenticatedError("Token not provided");
		}

		await onlineSessionsService.removeTokenFromSession(token);

		res.status(200).json({ message: "Token removed successfully" });
	}
}

export default new OnlineSessionsController();
