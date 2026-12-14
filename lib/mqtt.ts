"use client";

import mqtt, { type MqttClient } from "mqtt";
import { topics } from "@/lib/mqtt-topics";

export type MqttConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";
export type MqttSubscriptionState = "not-started" | "pending" | "subscribed" | "failed";

const inboundTopics = [topics.buttons, topics.status, topics.nowplaying];

function safeErrorMessage(error: unknown, username: string, password: string): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const credential of [username, password]) {
    if (credential) message = message.split(credential).join("[redacted]");
  }
  return message.replace(/(password|username|token|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}

export function connectMqtt(
  onState: (state: MqttConnectionState) => void,
  onMessage: (topic: string, value: unknown) => void,
  onError: (message: string) => void,
  onSubscription: (topic: string, state: MqttSubscriptionState, error?: string) => void,
): MqttClient | null {
  if (typeof window === "undefined") {
    onState("disconnected");
    onError("MQTT is available only in the browser.");
    return null;
  }

  const url = process.env.NEXT_PUBLIC_MQTT_URL;
  const username = process.env.NEXT_PUBLIC_MQTT_USERNAME;
  const password = process.env.NEXT_PUBLIC_MQTT_PASSWORD;

  if (!url || !username || !password) {
    onState("disconnected");
    onError("MQTT configuration is incomplete. Set NEXT_PUBLIC_MQTT_URL, NEXT_PUBLIC_MQTT_USERNAME, and NEXT_PUBLIC_MQTT_PASSWORD.");
    return null;
  }

  try {
    if (new URL(url).protocol !== "wss:") {
      onState("disconnected");
      onError("MQTT URL must use the secure wss:// protocol.");
      return null;
    }
  } catch {
    onState("disconnected");
    onError("MQTT URL is invalid.");
    return null;
  }

  const reportError = (error: unknown) => {
    const message = safeErrorMessage(error, username, password);
    console.error("[MQTT] error", message);
    onError(message);
  };

  onState("connecting");
  onError("");
  for (const topic of inboundTopics) onSubscription(topic, "pending");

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
      console.info("[MQTT] connect");
      onState("connected");
      onError("");
      for (const topic of inboundTopics) {
        onSubscription(topic, "pending");
        client.subscribe(topic, { qos: 1 }, (error, granted) => {
          const denied = granted?.some((grant) => Number(grant.qos) === 128);
          const subscriptionError = error || (denied ? new Error(`Broker denied subscription to ${topic}.`) : null);
          if (subscriptionError) {
            const message = safeErrorMessage(subscriptionError, username, password);
            console.error("[MQTT] subscription failed", { topic, error: message });
            onSubscription(topic, "failed", message);
            onError(message);
            return;
          }
          console.info("[MQTT] subscription succeeded", { topic });
          onSubscription(topic, "subscribed");
        });
      }
    });
    client.on("reconnect", () => {
      console.info("[MQTT] reconnect");
      onState("reconnecting");
      for (const topic of inboundTopics) onSubscription(topic, "pending");
    });
    client.on("close", () => {
      console.info("[MQTT] close");
      onState("disconnected");
      for (const topic of inboundTopics) onSubscription(topic, "not-started");
    });
    client.on("offline", () => {
      console.info("[MQTT] offline");
      onState("disconnected");
      for (const topic of inboundTopics) onSubscription(topic, "not-started");
    });
    client.on("error", (error) => {
      reportError(error);
      onState("disconnected");
    });
    client.on("message", (topic, payload) => {
      console.info("[MQTT] message", { topic, payloadBytes: payload.length });
      try {
        onMessage(topic, JSON.parse(payload.toString()));
      } catch {
        console.warn("[MQTT] ignored malformed JSON message", { topic });
      }
    });

    return client;
  } catch (error) {
    onState("disconnected");
    reportError(error);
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
