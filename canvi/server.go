package main

// The HTTP server. One origin serves three things:
//
//	/api/...        the primitives, for the shell, the CLI and any agent
//	/c/<token>/...  artifact files, always sandboxed into an opaque origin
//	/, /a/<id>      the shell (static)
//
// Identity comes from Tailscale Serve's headers, so the server only ever
// listens on loopback. Artifact code never gets the viewer's authority: it runs
// without an origin, can only load its own files, and reaches the API only
// through the shell's message bridge.

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"os"
	"path"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

//go:embed web types skills
var assets embed.FS

// build names this build by what it holds. A browser uses it to tell that the
// shell it has is an old copy, and to keep the copy it has while it is not.
var build = func() string {
	h := sha256.New()
	fs.WalkDir(assets, ".", func(p string, _ fs.DirEntry, _ error) error {
		if b, err := assets.ReadFile(p); err == nil {
			h.Write(append([]byte(p), b...))
		}
		return nil
	})
	return hex.EncodeToString(h.Sum(nil))[:16]
}()

var rank = map[string]int{"view": 1, "comment": 2, "interact": 3, "edit": 4, "owner": 5}

type Server struct {
	st       *Store
	url      string // public base URL, e.g. https://canvi.example.ts.net
	addr     string // the loopback address it listens on
	dev      string // fixed identity for local development and tests
	machines machineList
}

type ctx struct {
	login string
	actor map[string]string
	m     *Meta
	role  int
}

func role(m *Meta, login string) int {
	if login == m.Owner {
		return 5
	}
	r := rank[m.Grants[login]]
	if r == 0 && m.Access == "tailnet" {
		r = 1
	}
	return r
}

func (sv *Server) who(r *http.Request) string {
	if sv.dev != "" {
		if u := r.Header.Get("X-Dev-User"); u != "" {
			return u
		}
		return sv.dev
	}
	return r.Header.Get("Tailscale-User-Login")
}

func fail(w http.ResponseWriter, code int, msg string, extra ...any) {
	body := map[string]any{"error": msg}
	for i := 0; i+1 < len(extra); i += 2 {
		body[extra[i].(string)] = extra[i+1]
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(body)
}

func failErr(w http.ResponseWriter, err error, extra ...any) {
	switch {
	case errors.Is(err, errNotFound):
		fail(w, 404, "not found")
	case errors.Is(err, errConflict):
		fail(w, 409, "conflict", extra...)
	case errors.Is(err, errInvalid):
		fail(w, 400, err.Error())
	default:
		fail(w, 500, err.Error())
	}
}

func ok(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

// api wraps a handler with identity, the cross-site write check and, for
// routes naming an artifact, the role check. Artifacts the caller cannot see
// answer 404, the same as ones that do not exist.
func (sv *Server) api(min int, h func(http.ResponseWriter, *http.Request, *ctx)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c := &ctx{login: sv.who(r)}
		if c.login == "" {
			fail(w, 401, "no tailnet identity on this request")
			return
		}
		// A browser says where a request came from. Only this site's own pages
		// (or no page at all: the address bar, the command line) may call the API.
		if s := r.Header.Get("Sec-Fetch-Site"); s != "" && s != "same-origin" && s != "none" {
			fail(w, 403, "cross-site request refused")
			return
		}
		if r.Method != "GET" {
			// Browsers attach Origin to cross-site writes and cannot add a
			// custom header without a preflight this server never grants.
			if o := r.Header.Get("Origin"); (r.Header.Get("X-Canvi") != "1" && r.Header.Get("X-Easel") != "1") || (o != "" && o != sv.url) {
				fail(w, 403, "cross-site write refused")
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 64<<20)
			http.NewResponseController(w).SetReadDeadline(time.Now().Add(5 * time.Minute)) // a body may be large, not endless
		}
		w.Header().Set("Cache-Control", "no-store")
		// Where an agent published from. It becomes an argument to a command on
		// that machine, so it is a plain name or nothing.
		json.Unmarshal([]byte(r.Header.Get("X-Canvi-Actor")), &c.actor)
		for _, v := range c.actor {
			if v != "" && !nameRe.MatchString(v) {
				fail(w, 400, "the actor header holds plain names")
				return
			}
		}
		if id := r.PathValue("id"); id != "" {
			m, err := sv.st.Meta(id)
			if err != nil || role(m, c.login) == 0 {
				fail(w, 404, "not found")
				return
			}
			if c.m, c.role = m, role(m, c.login); c.role < min {
				fail(w, 403, "your role on this artifact does not allow that")
				return
			}
		}
		h(w, r, c)
	}
}

func (sv *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/me", sv.api(0, func(w http.ResponseWriter, r *http.Request, c *ctx) {
		ok(w, map[string]string{"login": c.login, "url": sv.url})
	}))
	mux.HandleFunc("GET /api/machines", sv.api(0, sv.machines.list))
	mux.HandleFunc("POST /api/machines/heartbeat", sv.api(0, sv.machines.heartbeat))
	mux.HandleFunc("GET /api/a", sv.api(0, sv.list))
	mux.HandleFunc("POST /api/a", sv.api(0, sv.create))
	mux.HandleFunc("GET /api/a/{id}", sv.api(1, sv.get))
	mux.HandleFunc("PATCH /api/a/{id}", sv.api(4, sv.patch))
	mux.HandleFunc("DELETE /api/a/{id}", sv.api(5, func(w http.ResponseWriter, r *http.Request, c *ctx) {
		if err := sv.st.Delete(c.m.ID, c.login); err != nil {
			failErr(w, err)
			return
		}
		ok(w, map[string]bool{"deleted": true})
	}))
	mux.HandleFunc("GET /api/a/{id}/v", sv.api(1, sv.versions))
	mux.HandleFunc("POST /api/a/{id}/v", sv.api(4, sv.commit))
	mux.HandleFunc("GET /api/a/{id}/f/{path...}", sv.api(1, sv.file))
	mux.HandleFunc("GET /api/a/{id}/view", sv.api(1, sv.view))
	mux.HandleFunc("GET /api/a/{id}/site.zip", sv.api(1, sv.siteZip))
	mux.HandleFunc("GET /api/a/{id}/chat/{path...}", sv.api(4, sv.chatGet))
	mux.HandleFunc("GET /api/a/{id}/d/{path...}", sv.api(1, sv.docGet))
	mux.HandleFunc("PUT /api/a/{id}/d/{path...}", sv.api(1, sv.docPut))
	mux.HandleFunc("PATCH /api/a/{id}/d/{path...}", sv.api(1, sv.docPut))
	mux.HandleFunc("DELETE /api/a/{id}/d/{path...}", sv.api(1, sv.docPut))
	mux.HandleFunc("GET /api/events", sv.api(0, sv.events))
	mux.HandleFunc("GET /c/{token}/{path...}", sv.content)

	web, _ := fs.Sub(assets, "web")
	static := http.FileServerFS(web)
	shell := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-src 'self' https://www.youtube-nocookie.com https://player.vimeo.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		http.ServeFileFS(w, r, web, "index.html")
	}
	mux.Handle("GET /_/", http.StripPrefix("/_/", static))
	mux.HandleFunc("GET /_/{$}", http.NotFound) // the shell is served only with its policy, at / and /a/ID
	mux.HandleFunc("GET /a/{id}", shell)
	mux.HandleFunc("GET /{$}", shell)
	_, host, _ := strings.Cut(sv.url, "://")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// A name that is not ours means another site's name was pointed at this
		// address (DNS rebinding) to make its pages same-origin with the API.
		if r.Host != host && r.Host != sv.addr {
			http.Error(w, "unknown host", http.StatusMisdirectedRequest)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Canvi-Build", build)
		if p := r.URL.Path; !strings.HasPrefix(p, "/api/") && !strings.HasPrefix(p, "/c/") { // the shell's own files: kept by the browser, asked after every time
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("ETag", `"`+build+`"`)
		}
		switch r.URL.Path {
		case "/_/rt.js", "/_/shot.js", "/_/kit.css", "/_/hanken.woff2": // what a page with no origin loads: the runtime, the picture maker, the look, its typeface
			w.Header().Set("Access-Control-Allow-Origin", "*")
		default:
			w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		}
		mux.ServeHTTP(w, r)
	})
}

// ---- artifacts

type view struct {
	*Meta
	Role  string          `json:"role"`
	URL   string          `json:"url"`
	Caps  []string        `json:"caps"`
	Files map[string]File `json:"files,omitempty"`
	Found string          `json:"found,omitempty"` // in a search: where in its text the words were
}

// show is an artifact as one person may see it. Who else it is shared with is
// the owner's business, and where its agent runs is its editors'.
func (sv *Server) show(m *Meta, login string, files bool) view {
	c, r := *m, role(m, login)
	if r < 5 {
		c.Grants = nil
	}
	if r < 4 {
		c.Subs = nil
	}
	v := view{Meta: &c, URL: sv.url + "/a/" + m.ID}
	for name, n := range rank {
		if n == r {
			v.Role = name
		}
	}
	if m.Head > 0 {
		f, caps, _ := sv.st.Files(m.ID, m.Head)
		if v.Caps = caps; files {
			v.Files = f
		}
	}
	return v
}

// list answers with what a person may see, newest first, narrowed by q (words
// to find: in names first, then in what the artifacts say), type, folder and
// archived=1. What is archived is left out unless it is asked for or searched
// for. With limit (and offset) the answer is one page of that list and what a
// sidebar counts: {items, total, kinds, folders, archived}.
func (sv *Server) list(w http.ResponseWriter, r *http.Request, c *ctx) {
	q := r.URL.Query()
	words, paged := strings.Fields(strings.ToLower(q.Get("q"))), q.Has("limit")
	kinds, folders, archived := map[string]int{"page": 0}, map[string]int{}, 0
	var named, said []*Meta // the words are in its name, or only in what it says
	found := map[string]string{}
each:
	for _, m := range sv.st.List() {
		if role(m, c.login) == 0 {
			continue
		}
		k := m.Type
		if k == "" {
			k = "page"
		}
		switch {
		case k == "type":
			kinds[m.ID] += 0 // a kind with nothing of it yet is still one a person can start
		case m.Archived:
			archived++
		default:
			if kinds[k]++; m.Folder != "" {
				folders[m.Folder]++
			}
		}
		if (q.Has("type") && k != q.Get("type")) || (!q.Has("type") && paged && k == "type") || (q.Has("folder") && m.Folder != q.Get("folder")) ||
			(m.Archived != (q.Get("archived") == "1") && (len(words) == 0 || q.Has("archived"))) {
			continue
		}
		name := strings.ToLower(m.Title + "\n" + m.Folder + "\n" + m.ID)
		for _, w := range words {
			if strings.Contains(name, w) {
				continue
			}
			text, low := sv.st.Text(m.ID)
			i := strings.Index(low, w)
			if i < 0 {
				continue each
			}
			if len(text) != len(low) { // lower case of another length: the places no longer line up
				text = low
			}
			if from, to := max(0, i-60), min(len(text), i+len(w)+90); found[m.ID] == "" {
				found[m.ID] = "…" + strings.ToValidUTF8(text[from:to], "") + "…"
			}
		}
		if found[m.ID] == "" {
			named = append(named, m)
		} else {
			said = append(said, m)
		}
	}
	hits := append(named, said...)
	total := len(hits)
	if paged {
		offset, _ := strconv.Atoi(q.Get("offset"))
		limit, _ := strconv.Atoi(q.Get("limit"))
		hits = hits[min(max(offset, 0), total):]
		hits = hits[:min(max(limit, 0), len(hits))]
	}
	items := []view{}
	for _, m := range hits {
		v := sv.show(m, c.login, false)
		v.Found = found[m.ID]
		items = append(items, v)
	}
	if !paged {
		ok(w, items)
		return
	}
	ok(w, map[string]any{"items": items, "total": total, "kinds": kinds, "folders": folders, "archived": archived})
}

// folderName is a folder as it is kept: one line, of a length that fits a sidebar.
func folderName(s string) (string, bool) {
	s = strings.TrimSpace(s)
	return s, len(s) <= 100 && !strings.ContainsFunc(s, unicode.IsControl)
}

func (sv *Server) get(w http.ResponseWriter, r *http.Request, c *ctx) {
	ok(w, sv.show(c.m, c.login, true))
}

// create makes an empty artifact, or one layered on a type. For a type it
// returns the type's SKILL.md, so the agent learns the format as it creates.
func (sv *Server) create(w http.ResponseWriter, r *http.Request, c *ctx) {
	var in struct{ Title, Type, Folder string }
	folder, named := "", false
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil && err != io.EOF {
		fail(w, 400, "bad JSON")
		return
	} else if folder, named = folderName(in.Folder); !named {
		fail(w, 400, "a folder is a name of one line, 100 characters at most")
		return
	}
	m := &Meta{Title: in.Title, Owner: c.login, Access: "private", Type: in.Type, Folder: folder}
	if m.Title == "" {
		m.Title = "Untitled"
	}
	out := map[string]any{}
	var layer string
	if in.Type != "" {
		t, err := sv.st.Meta(in.Type)
		// Only a type can be layered on: its files are public by design. Layering
		// on someone's artifact would keep reading it after access was withdrawn.
		if err != nil || t.Type != "type" || role(t, c.login) == 0 || t.Head == 0 {
			fail(w, 400, "unknown type "+in.Type)
			return
		}
		layer = t.ID + "@0" // follows the type, so editor fixes reach every artifact made from it
		if files, _, err := sv.st.Files(t.ID, t.Head); err == nil {
			if b, err := os.ReadFile(sv.st.BlobPath(files["SKILL.md"].Hash)); err == nil {
				out["instructions"] = string(b)
			}
		}
	}
	if err := sv.st.Create(m); err != nil {
		failErr(w, err)
		return
	}
	if layer != "" {
		if _, err := sv.st.Commit(m.ID, Commit{Layer: layer, By: c.login, Actor: c.actor, Msg: "Created from " + in.Type}); err != nil {
			failErr(w, err)
			return
		}
		m, _ = sv.st.Meta(m.ID)
	}
	out["artifact"] = sv.show(m, c.login, false)
	ok(w, out)
}

func (sv *Server) patch(w http.ResponseWriter, r *http.Request, c *ctx) {
	var in struct {
		Title    *string
		Access   *string
		Grants   map[string]*string
		Folder   *string
		Archived *bool
	}
	if json.NewDecoder(r.Body).Decode(&in) != nil {
		fail(w, 400, "bad JSON")
		return
	}
	if (in.Access != nil || in.Grants != nil || in.Folder != nil || in.Archived != nil) && c.role < 5 {
		fail(w, 403, "only the owner changes sharing, or where this is kept")
		return
	}
	if in.Folder != nil {
		if f, named := folderName(*in.Folder); named {
			in.Folder = &f
		} else {
			fail(w, 400, "a folder is a name of one line, 100 characters at most")
			return
		}
	}
	if in.Access != nil && *in.Access != "private" && *in.Access != "tailnet" {
		fail(w, 400, "access is private or tailnet")
		return
	}
	for _, g := range in.Grants {
		if g != nil && (rank[*g] == 0 || *g == "owner") {
			fail(w, 400, "role is view, comment, interact or edit")
			return
		}
	}
	m, err := sv.st.Update(c.m.ID, c.login, func(m *Meta) {
		if in.Title != nil {
			m.Title = *in.Title
		}
		if in.Access != nil {
			m.Access = *in.Access
		}
		if in.Folder != nil {
			m.Folder = *in.Folder
		}
		if in.Archived != nil {
			m.Archived = *in.Archived
		}
		for who, g := range in.Grants {
			if m.Grants == nil {
				m.Grants = map[string]string{}
			}
			if g == nil {
				delete(m.Grants, who)
			} else {
				m.Grants[who] = *g
			}
		}
	})
	if err != nil {
		failErr(w, err)
		return
	}
	ok(w, sv.show(m, c.login, false))
}

func (sv *Server) versions(w http.ResponseWriter, r *http.Request, c *ctx) {
	out := []*Version{}
	for n := c.m.Head; n > 0; n-- {
		if v, err := sv.st.Version(c.m.ID, n); err == nil {
			if v.Files = nil; c.role < 4 {
				v.Actor = nil
			}
			out = append(out, v)
		}
	}
	ok(w, out)
}

// commit publishes a version. The body is the files to write, as JSON; query
// parameters say what the writer last saw (base), whether unnamed files are
// kept (keep), which to remove (rm), and what to copy from other artifacts
// (copy=dest=id@n:path) or from an old version of this one (from=n).
func (sv *Server) commit(w http.ResponseWriter, r *http.Request, c *ctx) {
	q := r.URL.Query()
	cm := Commit{Base: -1, Keep: q.Get("keep") != "0", Put: map[string]File{}, Rm: q["rm"],
		Msg: q.Get("msg"), By: c.login, Actor: c.actor}
	if q.Get("force") != "1" {
		n, err := strconv.Atoi(q.Get("base"))
		if err != nil {
			fail(w, 400, "base (the version you last saw) is required")
			return
		}
		cm.Base = n
	}
	if q.Has("caps") {
		cm.Caps = strings.FieldsFunc(q.Get("caps"), func(r rune) bool { return r == ',' })
	}
	if from, err := strconv.Atoi(q.Get("from")); err == nil {
		old, err := sv.st.Version(c.m.ID, from)
		if err != nil {
			failErr(w, err)
			return
		}
		cm.Keep, cm.Put = false, old.Files
	}
	for _, cp := range q["copy"] {
		dst, src, _ := strings.Cut(cp, "=")
		ref, sp, _ := strings.Cut(src, ":")
		sid, ns, pinned := strings.Cut(ref, "@")
		dst, okDst := safePath(dst)
		sm, err := sv.st.Meta(sid)
		if !okDst || err != nil || role(sm, c.login) == 0 {
			fail(w, 400, "bad copy "+cp)
			return
		}
		sn := sm.Head
		if pinned {
			sn, _ = strconv.Atoi(ns)
		}
		files, _, _ := sv.st.Files(sid, sn)
		f, has := files[sp]
		if !has {
			fail(w, 400, "nothing to copy at "+src)
			return
		}
		cm.Put[dst] = f
	}
	if err := sv.jsonFiles(r.Body, &cm); err != nil {
		failErr(w, err)
		return
	}
	for i, p := range cm.Rm {
		if cm.Rm[i], _ = safePath(p); cm.Rm[i] == "" {
			fail(w, 400, "unsafe path "+p)
			return
		}
	}
	if c.m.Type != "" && c.m.Type != "type" { // the type owns everything else, the editor included
		live, _, _ := sv.st.Files(c.m.ID, c.m.Head)
		for p, f := range cm.Put {
			// A replacement (including restore) must keep unchanged project files too.
			if live[p] == f && (cm.Keep || !strings.HasPrefix(p, "project/")) {
				delete(cm.Put, p)
			} else if !strings.HasPrefix(p, "project/") {
				fail(w, 400, "this is a "+c.m.Type+" artifact: write only under project/ (got "+p+")")
				return
			}
		}
	}
	v, err := sv.st.Commit(c.m.ID, cm)
	if errors.Is(err, errConflict) {
		fail(w, 409, "conflict", "head", v.N, "by", v.By, "actor", v.Actor, "time", v.Time)
		return
	} else if err != nil {
		failErr(w, err)
		return
	}
	ok(w, map[string]any{"version": v, "url": sv.url + "/a/" + c.m.ID})
}

// jsonFiles reads the commit body, the same from the command line, a browser
// or curl: {"files": {"path": "text", "path": {"base64": "..."}, "path": null}}.
func (sv *Server) jsonFiles(body io.Reader, cm *Commit) error {
	var in struct {
		Files map[string]*json.RawMessage
	}
	if err := json.NewDecoder(body).Decode(&in); err != nil && err != io.EOF {
		return fmt.Errorf("%w: bad JSON body", errInvalid)
	}
	for name, raw := range in.Files {
		p, okPath := safePath(name)
		if !okPath {
			return fmt.Errorf("%w: unsafe path %s", errInvalid, name)
		}
		if raw == nil {
			cm.Rm = append(cm.Rm, p)
			continue
		}
		var text string
		var bin struct{ Base64 []byte }
		data := []byte(nil)
		if json.Unmarshal(*raw, &text) == nil {
			data = []byte(text)
		} else if json.Unmarshal(*raw, &bin) == nil {
			data = bin.Base64
		} else {
			return fmt.Errorf("%w: %s must be a string, {\"base64\": ...} or null", errInvalid, name)
		}
		f, err := sv.st.PutBlob(bytes.NewReader(data))
		if err != nil {
			return err
		}
		cm.Put[p] = f
	}
	return nil
}

func (sv *Server) pick(c *ctx, r *http.Request) int {
	if n, err := strconv.Atoi(r.URL.Query().Get("v")); err == nil && n > 0 && n <= c.m.Head {
		return n
	}
	return c.m.Head
}

// file returns raw bytes for tools. It is never rendered: served from the
// API origin as HTML it would run with the viewer's authority.
func (sv *Server) file(w http.ResponseWriter, r *http.Request, c *ctx) {
	files, _, err := sv.st.Files(c.m.ID, sv.pick(c, r))
	f, has := files[r.PathValue("path")]
	if err != nil || !has {
		fail(w, 404, "not found")
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", "attachment")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	b, _ := os.ReadFile(sv.st.BlobPath(f.Hash))
	w.Write(b)
}

func (sv *Server) view(w http.ResponseWriter, r *http.Request, c *ctx) {
	n, pin := sv.pick(c, r), 0
	if n != c.m.Head {
		pin = n // an old version is pinned; the latest follows the head
	}
	_, caps, _ := sv.st.Files(c.m.ID, n)
	ok(w, map[string]any{"v": n, "head": c.m.Head, "caps": caps, "src": "/c/" + sv.st.Sign(c.m.ID, pin, 24*time.Hour) + "/index.html"})
}

// content serves one version's files under its token. The token says which
// files; the caller must still be allowed to see the artifact, so a link that
// leaks, or outlives a withdrawn grant, opens nothing. The policy confines the
// page to that token's files plus the script and font CDNs, with no other
// network, no origin and no navigation. In an artifact made from a type the
// page is an editor showing what other people wrote, so there only script
// files run: nothing written inline in someone's content, and nothing under
// project/, where that content lives.
func (sv *Server) content(w http.ResponseWriter, r *http.Request) {
	id, n, valid := sv.st.Verify(r.PathValue("token"))
	m, err := sv.st.Meta(id)
	if who := sv.who(r); !valid || err != nil || who == "" || role(m, who) == 0 {
		http.Error(w, "not found", 404)
		return
	}
	if n == 0 {
		n = m.Head
	}
	files, _, err := sv.st.Files(id, n)
	p := r.PathValue("path")
	if p == "" {
		p = "index.html"
	}
	// An opaque origin needs this to fetch its own files, and to be told that
	// one is not there yet: an editor opened on something new has nothing to read.
	w.Header().Set("Access-Control-Allow-Origin", "*")
	f, has := files[p]
	if err != nil || !has {
		http.Error(w, "not found", 404)
		return
	}
	own := sv.url + "/c/" + r.PathValue("token") + "/"
	cdn := " https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://cdn.tailwindcss.com https://code.jquery.com"
	h, inline, content := w.Header(), "'unsafe-inline' ", m.Type != "" && strings.HasPrefix(p, "project/")
	if m.Type != "" {
		inline = ""
	}
	h.Set("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-modals allow-downloads; default-src 'none'; "+
		"script-src "+inline+own+" "+sv.url+"/_/rt.js "+sv.url+"/_/shot.js"+cdn+"; "+
		"style-src 'unsafe-inline' "+own+" "+sv.url+"/_/kit.css https://fonts.googleapis.com; font-src data: "+own+" "+sv.url+"/_/hanken.woff2 https://fonts.gstatic.com; "+
		"img-src data: blob: "+own+"; media-src data: blob: "+own+"; connect-src "+own+" "+sv.url+"/_/kit.css "+sv.url+"/_/hanken.woff2 https://fonts.googleapis.com https://fonts.gstatic.com; "+ // a page reads its own fonts to draw itself as a picture
		"frame-src https://www.youtube-nocookie.com https://player.vimeo.com; form-action 'none'; webrtc 'block'; base-uri "+own+"; frame-ancestors "+sv.url)
	if content {
		h.Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'")
	}
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	h.Set("Cache-Control", "no-store")
	ct := mime.TypeByExtension(path.Ext(p))
	if ct == "" {
		ct = "application/octet-stream"
	}
	h.Set("Content-Type", ct)
	b, err := os.ReadFile(sv.st.BlobPath(f.Hash))
	if err != nil {
		http.Error(w, "not found", 404)
		return
	}
	// A page being navigated to gets its runtime before any of its own script.
	// A page reading a file with fetch gets the bytes as stored.
	if d := r.Header.Get("Sec-Fetch-Dest"); strings.HasPrefix(ct, "text/html") && (d == "iframe" || d == "document") && !content {
		w.Write([]byte(`<!doctype html><script src="` + sv.url + `/_/rt.js"></script>`))
	}
	w.Write(b)
}

// ---- docs

// docRule gives the lowest role that may read and write a document path.
// users/<login>/ is private to that person, the owner included. Collections
// starting with "_" belong to the system: comments are open to commenters,
// anything else to editors.
func docRule(p, login string) (read, write int) {
	seg := strings.Split(p, "/")
	switch {
	case seg[0] == "users":
		if len(seg) > 1 && seg[1] == login {
			return 1, 1
		}
		return 9, 9
	case seg[0] == "_comments":
		return 1, 2
	case seg[0] == "_chats":
		return 4, 4
	case strings.HasPrefix(seg[0], "_"):
		return 4, 4
	}
	return 1, 3
}

func (sv *Server) docGet(w http.ResponseWriter, r *http.Request, c *ctx) {
	raw := r.PathValue("path")
	p, valid := safePath(strings.TrimSuffix(raw, "/"))
	if rd, _ := docRule(p, c.login); !valid || c.role < rd {
		fail(w, 404, "not found")
		return
	}
	if strings.HasSuffix(raw, "/") { // a trailing slash lists a collection
		docs := sv.st.ListDocs(c.m.ID, p)
		if strings.HasPrefix(p, "_chats") {
			visible := docs[:0]
			for _, d := range docs {
				if chatVisible(d.Data, c.login) {
					visible = append(visible, d)
				}
			}
			docs = visible
		}
		ok(w, docs)
		return
	}
	d, err := sv.st.GetDoc(c.m.ID, p)
	if err != nil || (strings.HasPrefix(p, "_chats/") && !chatVisible(d.Data, c.login)) {
		fail(w, 404, "not found")
		return
	}
	ok(w, d)
}

func (sv *Server) docPut(w http.ResponseWriter, r *http.Request, c *ctx) {
	p, valid := safePath(r.PathValue("path"))
	if _, wr := docRule(p, c.login); !valid || c.role < wr {
		fail(w, 403, "your role does not allow writing "+r.PathValue("path"))
		return
	}
	var data json.RawMessage
	if r.Method != "DELETE" {
		b, err := io.ReadAll(io.LimitReader(r.Body, maxDoc+1))
		if err != nil || len(b) > maxDoc || !json.Valid(b) {
			fail(w, 400, "body must be JSON under 1 MB")
			return
		}
		data = b
	}
	ifv := -1
	if s := r.Header.Get("If-Match"); s != "" {
		ifv, _ = strconv.Atoi(s)
	}
	// A comment thread is a record: {anchor, msgs: [{by, text, time, agent}],
	// resolved, agent} and nothing else. It only grows, each new message carries
	// the login of whoever sent it, and what it points at never changes. Only an
	// editor may hand it to an agent or delete it, and nobody else may change it
	// while it waits to be delivered. Keys are matched exactly, so no reader can
	// be shown a second copy of a field under another spelling.
	check := func(old, new json.RawMessage) error {
		if strings.HasPrefix(p, "_chats/") {
			return chatCheck(c, old, new)
		}
		if !strings.HasPrefix(p, "_comments/") {
			return nil
		}
		var a, b map[string]any
		json.Unmarshal(old, &a)
		json.Unmarshal(new, &b)
		bad := func(why string) error { return fmt.Errorf("%w: %s", errInvalid, why) }
		str := func(v any) string { s, _ := v.(string); return s }
		if (new == nil || str(a["agent"]) != str(b["agent"]) || a["agent"] == "requested") && c.role < 4 {
			return bad("only an editor sends a thread to the agent or deletes it")
		}
		if new == nil {
			return nil
		}
		was, _ := a["msgs"].([]any)
		now, _ := b["msgs"].([]any)
		_, anchored := b["anchor"].(map[string]any)
		_, settled := b["resolved"].(bool)
		for k := range b {
			if !slices.Contains([]string{"anchor", "msgs", "resolved", "agent"}, k) {
				return bad("a thread is {anchor, msgs, resolved, agent}")
			}
		}
		if len(now) == 0 || !(anchored || b["anchor"] == nil) || !(settled || b["resolved"] == nil) ||
			!slices.Contains([]any{nil, "", "requested", "delivered", "failed"}, b["agent"]) {
			return bad("a thread is {anchor, msgs, resolved, agent}")
		}
		if len(now) < len(was) || (old != nil && !reflect.DeepEqual(a["anchor"], b["anchor"])) {
			return bad("a thread only grows")
		}
		for i, x := range now {
			m, _ := x.(map[string]any)
			for k, v := range m {
				if _, flag := v.(bool); !(k == "agent" && flag) && !(k != "agent" && slices.Contains([]string{"by", "text", "time"}, k) && str(v) != "") {
					return bad("a message is {by, text, time, agent}")
				}
			}
			if i < len(was) {
				if w, _ := was[i].(map[string]any); m["by"] != w["by"] || m["text"] != w["text"] || (m["agent"] == true) != (w["agent"] == true) {
					return bad("a message cannot be changed once sent")
				}
			} else if m["by"] != c.login || str(m["text"]) == "" {
				return bad("a message is signed with your own login")
			}
		}
		return nil
	}
	d, err := sv.st.PutDoc(c.m.ID, p, data, ifv, r.Method == "PATCH", c.login, check)
	if errors.Is(err, errConflict) {
		fail(w, 409, "conflict", "v", d.V)
		return
	} else if err != nil {
		failErr(w, err)
		return
	}
	ok(w, d)
}

// ---- events

func sameJSON(a, b any) bool {
	var x, y any
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	return json.Unmarshal(ja, &x) == nil && json.Unmarshal(jb, &y) == nil && reflect.DeepEqual(x, y)
}

// events streams the log as server-sent events from a cursor (since, or
// Last-Event-ID on reconnect). A caller sees only what it could read directly.
func (sv *Server) events(w http.ResponseWriter, r *http.Request, c *ctx) {
	since, err := strconv.Atoi(r.Header.Get("Last-Event-ID"))
	if err != nil {
		if since, err = strconv.Atoi(r.URL.Query().Get("since")); err != nil {
			since = -1
		}
	}
	only, here := r.URL.Query().Get("a"), ""
	// Presence is something a request changes, so it is only taken from this
	// site's own pages: another site can make a browser send this GET.
	if m, err := sv.st.Meta(only); err == nil && role(m, c.login) > 0 && r.URL.Query().Has("here") && r.Header.Get("Sec-Fetch-Site") == "same-origin" {
		here = only + "/" + c.login
	}
	backlog, ch := sv.st.Subscribe(since, here)
	defer sv.st.Unsubscribe(ch)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	fl := w.(http.Flusher)
	send := func(e Event, replay bool) {
		if only != "" && e.A != only {
			return
		}
		m := e.Was // a deletion is judged by who could see the artifact when it went
		if e.Type != "delete" {
			m, _ = sv.st.Meta(e.A)
		}
		if m == nil || role(m, c.login) == 0 {
			return
		}
		if d, isDoc := e.Data.(map[string]any); isDoc && e.Type == "doc" {
			p := fmt.Sprint(d["path"])
			if rd, _ := docRule(p, c.login); role(m, c.login) < rd {
				return
			}
			if strings.HasPrefix(p, "_chats/") && !chatEventVisible(d["data"], c.login) {
				return
			}
			// A replay tells a returning client where each document stands now.
			// What a document used to say, or said before it was deleted, is gone.
			if cur, err := sv.st.GetDoc(e.A, p); replay && !(err != nil && d["deleted"] == true) && !(err == nil && fmt.Sprint(d["v"]) == fmt.Sprint(cur.V) && sameJSON(d["data"], cur.Data)) {
				return
			}
		}
		e.Was = nil
		b, _ := json.Marshal(e)
		if e.Seq > 0 { // presence has no place in the log, so it must not move the cursor
			fmt.Fprintf(w, "id: %d\n", e.Seq)
		}
		fmt.Fprintf(w, "data: %s\n\n", b)
	}
	fmt.Fprint(w, ": ready\n\n")
	for _, e := range backlog {
		send(e, true)
	}
	fl.Flush()
	tick := time.NewTicker(25 * time.Second)
	defer tick.Stop()
	for {
		select {
		case e, open := <-ch:
			if !open {
				return
			}
			send(e, false)
		case <-tick.C:
			fmt.Fprint(w, ": ping\n\n")
		case <-r.Context().Done():
			return
		}
		fl.Flush()
	}
}

// ---- startup

// seedTypes publishes the built-in types (the folders under types/) as
// ordinary artifacts readable by the whole tailnet, when their files changed.
func (sv *Server) seedTypes() error {
	dirs, _ := assets.ReadDir("types")
	for _, d := range dirs {
		id, put := d.Name(), map[string]File{}
		err := fs.WalkDir(assets, "types/"+id, func(p string, e fs.DirEntry, err error) error {
			if err != nil || e.IsDir() {
				return err
			}
			f, err := assets.Open(p)
			if err != nil {
				return err
			}
			defer f.Close()
			put[strings.TrimPrefix(p, "types/"+id+"/")], err = sv.st.PutBlob(f)
			return err
		})
		if err != nil {
			return err
		}
		layer := "" // a type that is a variation of another holds a `base` file naming it
		if b, err := assets.ReadFile("types/" + id + "/base"); err == nil {
			layer = strings.TrimSpace(string(b)) + "@0"
			delete(put, "base")
		}
		m, err := sv.st.Meta(id)
		if err != nil {
			m = &Meta{ID: id, Title: strings.ToUpper(id[:1]) + id[1:], Owner: "canvi", Access: "tailnet", Type: "type"}
			if err := sv.st.Create(m); err != nil {
				return err
			}
		}
		if old, _ := sv.st.Version(id, m.Head); old.Base != layer || fmt.Sprint(old.Files) != fmt.Sprint(put) {
			caps := []string{"artifact", "db", "user"}
			if _, err := sv.st.Commit(id, Commit{Base: -1, Put: put, Layer: layer, Caps: caps, By: "canvi", Msg: "Built-in type"}); err != nil {
				return err
			}
		}
	}
	return nil
}

func serve(dir, addr, url, dev string) error {
	host, _, err := net.SplitHostPort(addr)
	if ip := net.ParseIP(host); err != nil || ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("listen on a loopback address and put `tailscale serve` in front: identity comes from its headers")
	}
	st, err := Open(dir)
	if err != nil {
		return err
	}
	sv := &Server{st: st, url: strings.TrimRight(url, "/"), addr: addr, dev: dev, machines: machineList{nodes: map[string]machine{}}}
	if err := sv.seedTypes(); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "canvi: serving %s on %s (data in %s)\n", sv.url, addr, dir)
	return (&http.Server{Addr: addr, Handler: sv.Handler(), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}).ListenAndServe()
}
