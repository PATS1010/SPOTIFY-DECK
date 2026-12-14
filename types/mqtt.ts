export type ButtonAction="previous"|"play_pause"|"next"|"volume_up"|"volume_down"|"shuffle"|"repeat";
export type MqttButtonAction=ButtonAction|"extra"|"like"|"volume";
export type ButtonMapping=Record<"1"|"2"|"3"|"4",ButtonAction>;
export const DEFAULT_MAPPING:ButtonMapping={"1":"previous","2":"play_pause","3":"next","4":"volume_up"};
export type LyricLine={time_ms:number;text:string};
export type NowPlayingPayload={device:string;source?:"dashboard"|"worker";track_id?:string;title:string;artist:string;album:string;playing:boolean;progress_ms:number;duration_ms:number;volume:number;artwork_url:string;current_lyric:string;lyrics:LyricLine[]};
