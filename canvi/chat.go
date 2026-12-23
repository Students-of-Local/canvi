package main

// Machine chat. The browser owns an editor-only chat record; each machine's
// existing node service turns requests into a dedicated T3 thread and sends
// later prompts to that thread. Records are visible only to the person who
// started them, not to every editor of the artifact.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type machine struct {
	Host string    `json:"host"`
	By   string    `json:"-"`
	Seen time.Time `json:"seen"`
}

type machineList struct {
	mu    sync.RWMutex
	nodes map[string]machine
}

func (ml *machineList) heartbeat(w http.ResponseWriter, r *http.Request, c *ctx) {
	var m machine
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&m); err != nil || !nameRe.MatchString(m.Host) {
		fail(w, 400, "a machine heartbeat needs one plain host name")
		return
	}
	m.By, m.Seen = c.login, time.Now().UTC()
	ml.mu.Lock()
	ml.nodes[m.By+"/"+m.Host] = m
	ml.mu.Unlock()
	ok(w, m)
}

func (ml *machineList) list(w http.ResponseWriter, r *http.Request, c *ctx) {
	ml.mu.RLock()
	out := []machine{}
	for _, m := range ml.nodes {
		if m.By == c.login && time.Since(m.Seen) < 90*time.Second {
			out = append(out, m)
		}
	}
	ml.mu.RUnlock()
	slices.SortFunc(out, func(a, b machine) int { return strings.Compare(a.Host, b.Host) })
	ok(w, out)
}

type chatSession struct {
	Host   string    `json:"host"`
	Owner  string    `json:"owner"`
	Thread string    `json:"thread,omitempty"`
	Agent  string    `json:"agent"`
	Error  string    `json:"error,omitempty"`
	Title  string    `json:"title"`
	Msgs   []message `json:"msgs"`
}

func chatVisible(data json.RawMessage, login string) bool {
	var t chatSession
	return json.Unmarshal(data, &t) == nil && t.Owner == login
}

func chatEventVisible(data any, login string) bool {
	switch raw := data.(type) {
	case json.RawMessage:
		return chatVisible(raw, login)
	case []byte:
		return chatVisible(raw, login)
	case string:
		return chatVisible(json.RawMessage(raw), login)
	default:
		b, _ := json.Marshal(raw)
		return chatVisible(b, login)
	}
}

func (sv *Server) chatGet(w http.ResponseWriter, r *http.Request, c *ctx) {
	if p := r.PathValue("path"); p == "" || p == "/" { // GET /a/ID/chat/
		visible := []*Doc{}
		for _, d := range sv.st.ListDocs(c.m.ID, "_chats") {
			if chatVisible(d.Data, c.login) {
				visible = append(visible, d)
			}
		}
		ok(w, visible)
		return
	}
	raw, valid := safePath(strings.TrimSuffix(r.PathValue("path"), "/"))
	if raw == "" || !valid {
		fail(w, 404, "not found")
		return
	}
	if strings.HasSuffix(r.PathValue("path"), "/") {
		docs := sv.st.ListDocs(c.m.ID, raw)
		visible := docs[:0]
		for _, d := range docs {
			if chatVisible(d.Data, c.login) {
				visible = append(visible, d)
			}
		}
		ok(w, visible)
		return
	}
	d, err := sv.st.GetDoc(c.m.ID, raw)
	if err != nil || !chatVisible(d.Data, c.login) {
		fail(w, 404, "not found")
		return
	}
	ok(w, d)
}

// chatCheck applies the record rules after role checks. State and thread
// routing are changed only by the named machine's node; agent messages must
// come from the exact T3 thread that owns the chat. Messages never change.
func chatCheck(c *ctx, old, next json.RawMessage) error {
	bad := func(msg string) error { return fmt.Errorf("%w: %s", errInvalid, msg) }
	if next == nil {
		return bad("a chat cannot be deleted")
	}
	var previous, t chatSession
	_ = json.Unmarshal(old, &previous)
	var shape map[string]any
	if err := json.Unmarshal(next, &t); err != nil || json.Unmarshal(next, &shape) != nil {
		return bad("a chat must be an object")
	}
	for k := range shape {
		if !slices.Contains([]string{"host", "owner", "thread", "agent", "error", "title", "msgs"}, k) {
			return bad("unknown chat field " + k)
		}
	}
	if t.Owner != c.login || !nameRe.MatchString(t.Host) || len(t.Title) == 0 || len(t.Title) > 160 || len(t.Msgs) == 0 || len(t.Msgs) > 500 {
		return bad("a chat needs its owner, a machine, a title and messages")
	}
	if old == nil {
		if t.Thread != "" || t.Agent != "requested" {
			return bad("a new chat starts with no thread and an agent request")
		}
		return checkChatMessages(c, previous, t, false)
	}
	if t.Host != previous.Host || t.Owner != previous.Owner || t.Title != previous.Title {
		return bad("chat ownership and its machine cannot change")
	}
	if !slices.Contains([]string{"requested", "delivered", "failed"}, t.Agent) {
		return bad("bad chat state")
	}
	node := c.actor["host"] == t.Host && (c.actor["thread"] == "" || c.actor["thread"] == previous.Thread)
	if t.Thread != previous.Thread || t.Agent != previous.Agent || t.Error != previous.Error {
		freshPrompt := (len(t.Msgs) > len(previous.Msgs) || previous.Agent == "failed") && t.Thread == previous.Thread && t.Agent == "requested" && t.Error == ""
		if !freshPrompt && (!node || t.Agent == "" || len(t.Error) > 500 || (t.Thread != "" && !nameRe.MatchString(t.Thread))) {
			return bad("only the chat's own machine or thread can update its state")
		}
	}
	if len(t.Error) > 500 || (t.Thread != "" && !nameRe.MatchString(t.Thread)) {
		return bad("bad chat routing state")
	}
	return checkChatMessages(c, previous, t, true)
}

func checkChatMessages(c *ctx, old, next chatSession, existing bool) error {
	if len(next.Msgs) < len(old.Msgs) {
		return fmt.Errorf("%w: a chat only grows", errInvalid)
	}
	for i, m := range next.Msgs {
		if m.By != c.login || m.Text == "" || len(m.Text) > 100000 || m.Time.IsZero() {
			return fmt.Errorf("%w: a message needs your login, text and time", errInvalid)
		}
		if m.Agent && (!existing || (i >= len(old.Msgs) && (c.actor["thread"] != old.Thread || old.Thread == ""))) {
			return fmt.Errorf("%w: only the chat's own T3 thread can answer", errInvalid)
		}
		if existing && i < len(old.Msgs) && !reflect.DeepEqual(m, old.Msgs[i]) {
			return fmt.Errorf("%w: a message cannot be changed once sent", errInvalid)
		}
	}
	return nil
}

func (c *client) chat(id, sid string, args []string, fl map[string][]string) {
	base := "/api/a/" + id + "/d/_chats/"
	if len(args) == 0 {
		die("chat: use ls or reply")
	}
	switch args[0] {
	case "ls":
		var docs []Doc
		must(0, c.do("GET", base, nil, &docs))
		for _, d := range docs {
			var t chatSession
			_ = json.Unmarshal(d.Data, &t)
			fmt.Printf("session %s [%s] %s · %s\n", d.ID, t.Agent, plain(t.Host), plain(t.Title))
			for _, m := range t.Msgs {
				who := "you"
				if m.Agent {
					who = "agent"
				}
				fmt.Printf("  %s: %s\n", who, plain(m.Text))
			}
		}
	case "reply":
		if len(args) < 2 || args[1] == "" {
			die("chat reply needs text")
		}
		var d Doc
		must(0, c.do("GET", base+sid, nil, &d))
		var t chatSession
		must(0, json.Unmarshal(d.Data, &t))
		me := struct{ Login string }{}
		must(0, c.do("GET", "/api/me", nil, &me))
		t.Msgs = append(t.Msgs, message{By: me.Login, Agent: true, Text: args[1], Time: time.Now().UTC()})
		t.Agent, t.Error = "delivered", ""
		body, _ := json.Marshal(t)
		must(0, c.do("PUT", base+sid, bytes.NewReader(body), nil, "If-Match", strconv.Itoa(d.V)))
		fmt.Println("ok", sid)
	default:
		die("chat: unknown operation %q", args[0])
	}
}

// heartbeat advertises the node only to its owner. The browser never sees a
// project path, credentials or thread ids for other machines.
func (c *client) heartbeat(host string) {
	body, _ := json.Marshal(machine{Host: host})
	for {
		_ = c.do("POST", "/api/machines/heartbeat", bytes.NewReader(body), nil)
		time.Sleep(25 * time.Second)
	}
}

type t3Target struct {
	Project  string
	Provider string
	Model    string
}

// chatTarget asks T3, not the model catalog on another machine, how this
// artifact's publisher was configured. A human-made artifact may have no
// publishing thread, so explicit node configuration remains the fallback.
func (c *client) chatTarget(project string, artifact *view, host, login string) t3Target {
	target := t3Target{Project: project, Provider: os.Getenv("CANVI_T3_PROVIDER"), Model: os.Getenv("CANVI_T3_MODEL")}
	for i := len(artifact.Subs) - 1; i >= 0; i-- {
		sub := artifact.Subs[i]
		if sub.Host != host || sub.By != login || !nameRe.MatchString(sub.Thread) {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		out, err := exec.CommandContext(ctx, t3bin(), "thread", "show", sub.Thread, "--messages", "0", "--json").Output()
		cancel()
		if err != nil {
			break
		}
		var response struct {
			Thread struct {
				ProjectID string `json:"projectId"`
				Provider  string `json:"providerInstanceId"`
				Model     string `json:"model"`
			} `json:"thread"`
		}
		if json.Unmarshal(out, &response) == nil && response.Thread.ProjectID != "" {
			if target.Project == "" {
				target.Project = response.Thread.ProjectID
			}
			if target.Provider == "" {
				target.Provider = response.Thread.Provider
			}
			if target.Model == "" {
				target.Model = response.Thread.Model
			}
		}
		break
	}
	if target.Project == "" {
		target.Project, _ = os.Getwd()
	}
	return target
}

func t3Output(bin, project, title, prompt string, started bool, target ...t3Target) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	args := []string{"thread", "send", project, "-"}
	if started {
		args = []string{"thread", "start", "--json", "--title", title}
		if len(target) > 0 && target[0].Provider != "" && target[0].Model != "" {
			args = append(args, "--provider", target[0].Provider, "--model", target[0].Model)
		}
		args = append(args, project, "-")
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Stdin = strings.NewReader(prompt)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
	}
	if !started {
		return "", nil
	}
	var find func(any) string
	find = func(v any) string {
		switch x := v.(type) {
		case map[string]any:
			for _, k := range []string{"threadId", "thread_id", "id"} {
				if s, ok := x[k].(string); ok && nameRe.MatchString(s) {
					return s
				}
			}
			for _, k := range []string{"thread", "result", "data"} {
				if s := find(x[k]); s != "" {
					return s
				}
			}
		}
		return ""
	}
	// --json keeps machine output on stdout, but normal CLI notices can still
	// surround it on stderr. Accept a JSON document or one JSON object per line.
	candidates := []string{string(out)}
	candidates = append(candidates, strings.Split(string(out), "\n")...)
	for _, candidate := range candidates {
		var value any
		if json.Unmarshal([]byte(candidate), &value) == nil {
			if id := find(value); id != "" {
				return id, nil
			}
		}
	}
	if id := strings.TrimSpace(string(out)); nameRe.MatchString(id) {
		return id, nil
	}
	return "", fmt.Errorf("T3 did not return a thread id")
}

func (c *client) deliverChat(host, project, artifactID, path string, doc *Doc, artifact *view, login string) {
	var t chatSession
	if json.Unmarshal(doc.Data, &t) != nil || t.Agent != "requested" || t.Host != host || t.Owner != login {
		return
	}
	sid := strings.TrimPrefix(path, "_chats/")
	var b strings.Builder
	fmt.Fprintf(&b, "[Canvi chat] A direct message from your user %s on %q.\nArtifact: %s (id %s)\nChat session: %s\n\n", t.Owner, artifact.Title, artifact.URL, artifactID, sid)
	if artifact.Type == "model" {
		fmt.Fprintf(&b, "For this 3D build, read the format with `canvi get model SKILL.md` and inspect `canvi get %s` before editing. Keep questions and reviews read-only. Only publish parts or progress for requested edits with publication approval. Respect any request to review first.\n", artifactID)
	}
	for i, m := range t.Msgs {
		if i > 0 {
			b.WriteString("\n---\n")
		}
		fmt.Fprintf(&b, "%s (%s):\n%s\n", m.By, m.Time.Format(time.RFC3339), m.Text)
	}
	fmt.Fprintf(&b, "\nThis is a chat with your user, not a page comment. Help with what they asked. When your response is ready, post it to this chat with:\n  canvi chat reply %s %s \"<your response>\"\n", artifactID, sid)
	started := t.Thread == ""
	target := c.chatTarget(project, artifact, host, login)
	var err error
	thread := t.Thread
	if started {
		thread, err = t3Output(t3bin(), target.Project, "Canvi · "+artifact.Title, b.String(), true, target)
	} else {
		_, err = t3Output(t3bin(), thread, "", b.String(), false)
	}
	for try := 0; err != nil && try < 2; try++ {
		time.Sleep(time.Duration(try+1) * time.Second)
		if started {
			thread, err = t3Output(t3bin(), target.Project, "Canvi · "+artifact.Title, b.String(), true, target)
		} else {
			_, err = t3Output(t3bin(), thread, "", b.String(), false)
		}
	}
	// Re-read before writing: a person may have sent another prompt meanwhile.
	var latest Doc
	if c.do("GET", "/api/a/"+artifactID+"/d/"+path, nil, &latest) != nil || json.Unmarshal(latest.Data, &t) != nil {
		return
	}
	if err != nil {
		t.Agent, t.Error = "failed", strings.TrimSpace(err.Error())
		if len(t.Error) > 500 {
			t.Error = t.Error[:500]
		}
	} else {
		t.Thread, t.Agent, t.Error = thread, "delivered", ""
	}
	body, _ := json.Marshal(t)
	_ = c.do("PUT", "/api/a/"+artifactID+"/d/"+path, bytes.NewReader(body), nil, "If-Match", strconv.Itoa(latest.V))
	fmt.Fprintf(os.Stderr, "canvi node: chat %s on %s: %s\n", sid, host, t.Agent)
}
