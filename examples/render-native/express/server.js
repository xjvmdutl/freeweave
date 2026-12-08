import express from "express";

const app = express();
app.get("/", (_req, res) => res.json({ app: "express", greeting: process.env.GREETING ?? "hello" }));
app.listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
