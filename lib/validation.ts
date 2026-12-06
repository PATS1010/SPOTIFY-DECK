import type { ButtonAction, ButtonMapping, MqttButtonAction } from "@/types/mqtt";
const actions:ButtonAction[]=["previous","play_pause","next","volume_up","volume_down","shuffle","repeat"];
export function isAction(value:unknown):value is ButtonAction{return typeof value==="string"&&actions.includes(value as ButtonAction)}
export function isMapping(value:unknown):value is ButtonMapping{if(!value||typeof value!=="object")return false;const m=value as Record<string,unknown>;return ["1","2","3","4"].every(k=>isAction(m[k]))}
export function isButtonEvent(value:unknown):value is {device:string;action:MqttButtonAction;timestamp:number;event_id?:string;volume_percent?:number;volume?:number;value?:number}{if(!value||typeof value!=="object")return false;const v=value as Record<string,unknown>;return v.device==="001"&&[...actions,"extra","like","volume"].includes(v.action as MqttButtonAction)&&typeof v.timestamp==="number"&&Number.isFinite(v.timestamp)}

/** ESP32 potentiometer messages use a normalized 0-100 volume field. */
export function getVolumeValue(value:unknown):number|null{
 if(!value||typeof value!=="object")return null;
 const message=value as Record<string,unknown>;
 if(message.device!=="001")return null;
 const candidate=message.volume_percent??message.volume??(message.action==="volume"?message.value:undefined);
 if(typeof candidate!=="number"||!Number.isFinite(candidate))return null;
 return Math.round(Math.max(0,Math.min(100,candidate)));
}
