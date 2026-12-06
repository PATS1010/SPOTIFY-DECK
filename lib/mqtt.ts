"use client";

import mqtt, { type MqttClient } from "mqtt";
import { topics } from "@/lib/mqtt-topics";

export type MqttConnectionState = "connecting" | "connected" | "reconnecting" | "offline" | "error";

export function connectMqtt(
  onState: (state: MqttConnectionState) => void,
  onMessage: (topic: string, value: unknown) => void,
): MqttClient | null {
  if (typeof window === "undefined") {
    onState("offline");
    return null;
  }

  const url = process.env.NEXT_PUBLIC_MQTT_URL;
  const username = process.env.NEXT_PUBLIC_MQTT_USERNAME;
  const password = process.env.NEXT_PUBLIC_MQTT_PASSWORD;

  if (!url || !username || !password) {
    onState("offline");
    return null;
  }

  try {
    const brokerUrl = new URL(url);
    if (brokerUrl.protocol !== "wss:") {
      onState("error");
      return null;
    }
  } catch {
    onState("error");
    return null;
  }

  onState("connecting");

  try {
    const client = mqtt.connect(url, {
      username,
      password,
      clientId: `spotifydeck_web_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      clean: true,
      connectTimeout: 10000,
      reconnectPeriod: 3000,
      keepalive: 30,
    });

    client.on("connect", () => {
      client.subscribe([topics.buttons, topics.status], { qos: 1 }, (error) => {
        onState(error ? "error" : "connected");
      });
    });
    client.on("reconnect", () => onState("reconnecting"));
    client.on("offline", () => onState("offline"));
    client.on("close", () => onState("offline"));
    client.on("error", () => onState("error"));
    client.on("message", (topic, payload) => {
      try {
        onMessage(topic, JSON.parse(payload.toString()));
      } catch {
        // Ignore malformed JSON MQTT messages.
      }
    });

    return client;
  } catch {
    onState("error");
    return null;
  }
}

export function publishMqtt(
  client: MqttClient | null,
  topic: string,
  value: unknown,
  options: { qos?: 0 | 1 | 2; retain?: boolean } = {},
): boolean {
  if (!client?.connected) return false;
  client.publish(topic, JSON.stringify(value), options);
  return true;
}
