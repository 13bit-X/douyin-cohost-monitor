package main

// Request parameters and the live WebSocket handshake are adapted from the
// MIT-licensed douyin-mcp v0.1.0. See UPSTREAM-LICENSE.

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/yunsur/douyin-mcp/douyin"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

const liveBase = "https://live.douyin.com"
const liveHost = "live.douyin.com"
const pushEndpoint = "wss://webcast100-ws-web-hl.douyin.com/webcast/im/push/v2/"
const maxPacketSize = 8 << 20

func (r *room) refreshSession(ctx context.Context) {
	now := time.Now()
	if now.Before(r.refreshAfter) {
		return
	}
	// Use one synchronous refresh per client. The upstream asynchronous
	// fallback shares its mutable cookie jar with other HTTP operations.
	refresh, cancel := context.WithTimeout(ctx, 2400*time.Millisecond)
	defer cancel()
	if token, err := r.client.PrimeMsToken(refresh); err == nil && token != "" {
		r.msToken = token
		r.refreshAfter = now.Add(9 * time.Minute)
		return
	}
	r.msToken = douyin.GenerateMsToken()
	r.client.SetMsToken(r.msToken)
	r.refreshAfter = now.Add(time.Minute)
}

func (r *room) snapshot(ctx context.Context, cmd command) (*douyin.Response, error) {
	isRosterProbe := cmd.Action == "roster_probe"
	if !isRosterProbe {
		r.refreshSession(ctx)
	}
	prof := douyin.GetProfile()
	p := douyin.NewParams()
	for _, pair := range [][2]string{
		{"aid", "6383"}, {"app_name", "douyin_web"}, {"live_id", "1"},
		{"device_platform", "web"}, {"language", "zh-CN"}, {"enter_from", "link_share"},
		{"cookie_enabled", "true"}, {"screen_width", prof.ScreenWidth}, {"screen_height", prof.ScreenHeight},
		{"browser_language", "zh-CN"}, {"browser_platform", prof.Platform},
		{"browser_name", prof.BrowserName}, {"browser_version", prof.BrowserVersion},
		{"os_name", "Windows"}, {"os_version", "10"},
	} {
		p.Add(pair[0], pair[1])
	}
	path := "/webcast/room/web/enter/"
	if cmd.Action == "roster" || isRosterProbe {
		path = "/webcast/linkmic/list/"
		for _, pair := range [][2]string{
			{"room_id", cmd.LiveID}, {"channel_id", cmd.ChannelID}, {"offset", "0"}, {"count", "50"},
			{"link_status", "4"}, {"scene", "1"}, {"request_source", "audience_enter_room"}, {"anchor_id", cmd.AnchorID},
		} {
			p.Add(pair[0], pair[1])
		}
	} else {
		p.Add("web_rid", cmd.entry())
	}
	p.Add("msToken", r.msToken)
	p.WithABogusHost(r.client, nil, liveHost)
	headers := douyin.BuildHeaders(douyin.HeaderGET)
	headers.SetReferer(liveBase + "/" + cmd.entry())
	response, err := r.client.HTTP.Get(ctx, douyin.BuildURL(liveBase+path, p.SpliceURL()), headers, r.client.CookieStr())
	if err != nil {
		return nil, err
	}
	if !isRosterProbe {
		for _, c := range response.Cookies {
			if c.Value != "" {
				r.client.Cookie.Set(c.Name, c.Value)
			}
		}
	}
	return response, nil
}

func snapshotResponseFailure(response *douyin.Response) string {
	if response.StatusCode != http.StatusOK {
		return "http_status"
	}
	if len(response.Body) > maxPacketSize {
		return "response_too_large"
	}
	body := bytes.TrimLeft(response.Body, " \t\r\n")
	if len(body) == 0 || (body[0] != '{' && body[0] != '[') || !json.Valid(body) {
		return "invalid_json"
	}
	return ""
}

type handshake struct {
	roomID   string
	userID   string
	cookie   string
	cursor   string
	internal string
	seed     proto.Message
}

func (w *worker) listen(ctx context.Context, r *room, cmd command, send func(event), recent *replayWindow) error {
	setup, cancel := context.WithTimeout(ctx, 22*time.Second)
	defer cancel()
	var start handshake
	err := w.withRoomRequest(setup, r, func() error {
		info, err := r.client.GetLiveInfo(setup, cmd.entry())
		if err != nil {
			return err
		}
		start.roomID, _ = info["room_id"].(string)
		start.userID, _ = info["user_id"].(string)
		if !idPattern.MatchString(start.roomID) || !idPattern.MatchString(start.userID) {
			return errors.New("invalid live stream identity")
		}
		anchorID, _ := info["anchor_id"].(string)
		// The upstream parser can substitute the viewer ID when the anchor is absent.
		// Always require the internal room ID the profile linked to the verified anchor.
		if start.roomID != cmd.LiveID || anchorID != "" && anchorID != start.userID && anchorID != cmd.AnchorID {
			return errors.New("live stream identity changed")
		}
		r.refreshSession(setup)
		data, err := r.client.GetWebcastDetail(setup, start.userID, start.roomID, liveBase+"/"+cmd.entry())
		if err != nil {
			return err
		}
		start.cookie = r.client.CookieStr()
		if decoded, err := douyin.ProtoUnmarshal("LiveResponse", data); err == nil {
			start.seed = decoded
			start.cursor = douyin.ProtoFieldString(decoded, "cursor")
			start.internal = douyin.ProtoFieldString(decoded, "internalExt")
		}
		return nil
	})
	if err != nil {
		return err
	}

	prof := douyin.GetProfile()
	headers := http.Header{}
	headers.Set("Cookie", start.cookie)
	headers.Set("Origin", liveBase)
	headers.Set("Pragma", "no-cache")
	headers.Set("Cache-Control", "no-cache")
	headers.Set("Accept-Language", prof.AcceptLanguage)
	headers.Set("User-Agent", prof.UA)
	dialer := *websocket.DefaultDialer
	dialer.HandshakeTimeout = 12 * time.Second
	if rawProxy := douyin.ProxyFromEnv(); rawProxy != "" {
		if !strings.Contains(rawProxy, "://") {
			rawProxy = "http://" + rawProxy
		}
		proxy, err := url.Parse(rawProxy)
		if err == nil && (proxy.Scheme == "http" || proxy.Scheme == "https" || proxy.Scheme == "socks5") {
			dialer.Proxy = http.ProxyURL(proxy)
		}
	}
	conn, response, err := dialer.DialContext(setup, pushURL(r.client, start), headers)
	if err != nil {
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}
		return err
	}
	conn.SetReadLimit(maxPacketSize)
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	connected := true
	send(event{Kind: "socket", Connected: &connected})

	var writer sync.Mutex
	write := func(data []byte) error {
		writer.Lock()
		defer writer.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		return conn.WriteMessage(websocket.BinaryMessage, data)
	}
	hbCtx, stopHeartbeat := context.WithCancel(ctx)
	defer stopHeartbeat()
	go func() {
		if heartbeatErr := heartbeat(hbCtx, write); heartbeatErr != nil {
			_ = conn.Close()
		}
	}()
	emitMessages(start.seed, send, recent)
	for ctx.Err() == nil {
		_ = conn.SetReadDeadline(time.Now().Add(75 * time.Second))
		_, data, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		frame, response := decodePush(data)
		if response == nil {
			continue
		}
		if field(response, "needAck").Bool() {
			ack, err := makeFrame("ack", field(frame, "logId").Uint(), []byte(douyin.ProtoFieldString(response, "internalExt")))
			if err != nil {
				return err
			}
			if err := write(ack); err != nil {
				return err
			}
		}
		emitMessages(response, send, recent)
	}
	return ctx.Err()
}

func pushURL(client *douyin.Client, start handshake) string {
	prof := douyin.GetProfile()
	parameters := [][2]string{
		{"app_name", "douyin_web"}, {"version_code", "180800"},
		{"webcast_sdk_version", "1.0.15"}, {"update_version_code", "1.0.15"},
		{"compress", "gzip"}, {"device_platform", "web"}, {"cookie_enabled", "true"},
		{"screen_width", "1707"}, {"screen_height", "960"}, {"browser_language", "zh-CN"},
		{"browser_platform", "Win32"}, {"browser_name", "Mozilla"},
		{"browser_version", strings.TrimPrefix(prof.UA, "Mozilla/")},
		{"browser_online", "true"}, {"tz_name", "Etc/GMT-8"},
		{"cursor", start.cursor}, {"internal_ext", start.internal}, {"host", liveBase},
		{"aid", "6383"}, {"live_id", "1"}, {"did_rule", "3"}, {"endpoint", "live_pc"},
		{"support_wrds", "1"}, {"user_unique_id", start.userID}, {"im_path", "/webcast/im/fetch/"},
		{"identity", "audience"}, {"need_persist_msg_count", "15"}, {"insert_task_id", ""},
		{"live_reason", ""}, {"room_id", start.roomID}, {"heartbeatDuration", "0"},
		{"signature", client.XSigner.Signature(start.roomID, start.userID)},
	}
	var path strings.Builder
	path.WriteString(pushEndpoint)
	for i, pair := range parameters {
		if i == 0 {
			path.WriteByte('?')
		} else {
			path.WriteByte('&')
		}
		path.WriteString(url.QueryEscape(pair[0]))
		path.WriteByte('=')
		path.WriteString(url.QueryEscape(pair[1]))
	}
	return path.String()
}

func field(msg proto.Message, name protoreflect.Name) protoreflect.Value {
	value := msg.ProtoReflect()
	return value.Get(value.Descriptor().Fields().ByName(name))
}

func makeFrame(kind string, logID uint64, payload []byte) ([]byte, error) {
	msg, err := douyin.ProtoNew("PushFrame")
	if err != nil {
		return nil, err
	}
	msg.Set(msg.Descriptor().Fields().ByName("payloadType"), protoreflect.ValueOfString(kind))
	if logID != 0 {
		msg.Set(msg.Descriptor().Fields().ByName("logId"), protoreflect.ValueOfUint64(logID))
	}
	if len(payload) != 0 {
		msg.Set(msg.Descriptor().Fields().ByName("payload"), protoreflect.ValueOfBytes(payload))
	}
	return douyin.ProtoMarshal(msg)
}

func heartbeat(ctx context.Context, write func([]byte) error) error {
	message, err := makeFrame("hb", 0, nil)
	if err != nil {
		return err
	}
	interval := time.NewTicker(5 * time.Second)
	defer interval.Stop()
	for ctx.Err() == nil {
		if err := write(message); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-interval.C:
		}
	}
	return nil
}

func decodePush(data []byte) (proto.Message, proto.Message) {
	if len(data) > maxPacketSize {
		return nil, nil
	}
	frame, err := douyin.ProtoUnmarshal("PushFrame", data)
	if err != nil {
		return nil, nil
	}
	kind := field(frame, "payloadType").String()
	payload := field(frame, "payload").Bytes()
	if len(payload) == 0 || kind == "hb" || kind == "ack" {
		return nil, nil
	}
	encoding := field(frame, "payloadEncoding").String()
	if encoding == "gzip" || bytes.HasPrefix(payload, []byte{0x1f, 0x8b}) {
		reader, err := gzip.NewReader(bytes.NewReader(payload))
		if err != nil {
			return nil, nil
		}
		payload, err = io.ReadAll(io.LimitReader(reader, maxPacketSize+1))
		_ = reader.Close()
		if err != nil || len(payload) > maxPacketSize {
			return nil, nil
		}
	} else if encoding != "" && encoding != "none" {
		return nil, nil
	}
	response, err := douyin.ProtoUnmarshal("LiveResponse", payload)
	if err != nil {
		return nil, nil
	}
	return frame, response
}

type replayKey struct {
	method string
	id     int64
}

type replayWindow struct {
	seen map[replayKey]struct{}
	keys [512]replayKey
	next int
}

func newReplayWindow() *replayWindow {
	return &replayWindow{seen: make(map[replayKey]struct{})}
}

func (w *replayWindow) duplicate(method string, id int64) bool {
	if id == 0 {
		return false
	}
	key := replayKey{method: method, id: id}
	if _, exists := w.seen[key]; exists {
		return true
	}
	delete(w.seen, w.keys[w.next])
	w.keys[w.next] = key
	w.seen[key] = struct{}{}
	w.next = (w.next + 1) % len(w.keys)
	return false
}

func emitMessages(response proto.Message, send func(event), recent *replayWindow) {
	if response == nil {
		return
	}
	messages := field(response, "messagesList").List()
	for i := 0; i < messages.Len(); i++ {
		value := messages.Get(i).Message().Interface()
		method := field(value, "method").String()
		canonical := strings.TrimPrefix(method, "Webcast")
		switch canonical {
		case "LinkMessage", "LinkMicBattleMethod", "LinkMicBattleFinishMethod", "ControlMessage":
			payload := field(value, "payload").Bytes()
			if len(payload) != 0 && !recent.duplicate(canonical, field(value, "msgId").Int()) {
				send(event{Kind: "push", Method: method, Payload: payload})
			}
		}
	}
}
