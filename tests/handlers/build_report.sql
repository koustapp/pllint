-- expected: select-into-without-exception, select-into-without-exception, when-others-null, when-others-null
function build_report (
    p_data      in blob,
    p_name      in varchar2,
    p_template  in varchar2 default 'DEFAULT',
    p_format    in varchar2 default 'PDF'
    ) return clob
    is
      c_trim_pages  constant boolean := true;

      l_blob      blob;
      l_encoded   clob;
      l_layout    clob;
      l_response  clob;
      l_text      clob;
      l_tmp       clob;
      l_mime      varchar2(50);
      l_kind      varchar2(20);
      l_lower     varchar2(500);
      l_status    number;
      l_first     number;
      l_last      number;
      l_found     number;
      l_from      number;
      l_trimmed   varchar2(3) := 'no';

      function trim_blank_pages (p_in in blob) return blob is
        l_out blob;
        l_at  pls_integer;
        l_old raw(20) := utl_raw.cast_to_raw('/Blank 1');
        l_new raw(20) := utl_raw.cast_to_raw('/Blank 0');
      begin
        if p_in is null
           or dbms_lob.instr(p_in, utl_raw.cast_to_raw('SCANNED'), 1, 1) = 0
           or dbms_lob.instr(p_in, l_old, 1, 1) = 0 then
          return p_in;
        end if;
        dbms_lob.createtemporary(l_out, true);
        dbms_lob.copy(l_out, p_in, dbms_lob.getlength(p_in));
        loop
          l_at := dbms_lob.instr(l_out, l_old, 1, 1);
          exit when l_at = 0;
          dbms_lob.write(l_out, utl_raw.length(l_new), l_at, l_new);
        end loop;
        l_trimmed := 'yes';
        return l_out;
      end;

begin
    -- Input file
    if p_data is null then
        l_blob := storage_pkg.get_object_blob('reports/', p_name);
    else
        l_blob := p_data;
    end if;

    l_lower := lower(p_name);
    if l_lower like '%.pdf' and c_trim_pages then
        l_blob := trim_blank_pages(l_blob);
    end if;

    l_encoded := apex_web_service.blob2clobbase64(l_blob);
    l_encoded := replace(l_encoded, chr(10), '');
    l_encoded := replace(l_encoded, chr(13), '');

    -- Layout
    select layout into l_layout
        from report_layouts
    where name = p_template and format = p_format;

    if    l_lower like '%.pdf'  then l_mime := 'application/pdf'; l_kind := 'document';
    elsif l_lower like '%.png'  then l_mime := 'image/png';       l_kind := 'image';
    elsif l_lower like '%.jpg'
        or l_lower like '%.jpeg' then l_mime := 'image/jpeg';      l_kind := 'image';
    else
        raise_application_error(-20100, 'Unsupported format: ' || p_name);
    end if;

    l_response := apex_web_service.make_rest_request(
                  p_url              => 'https://reports.example.com/v1/render',
                  p_http_method      => 'POST',
                  p_body             => l_layout,
                  p_transfer_timeout => 600);
    l_status := apex_web_service.g_status_code;

    if l_status not between 200 and 299 then
        raise_application_error(-20002,
        'Renderer error ' || l_status || ' : ' || substr(l_response, 1, 500));
    end if;

    select jt.text_value into l_text
    from json_table(l_response, '$.blocks[*]'
           columns (block_type varchar2(20) path '$.type',
                    text_value clob         path '$.text')) jt
    where jt.block_type = 'text'
    fetch first 1 row only;

    l_first := dbms_lob.instr(l_text, '{', 1, 1);
    l_last  := 0;
    l_from  := 1;
    loop
        l_found := dbms_lob.instr(l_text, '}', l_from, 1);
        exit when l_found = 0;
        l_last := l_found;
        l_from := l_found + 1;
    end loop;

    if p_template not in ('PLAIN', 'RAW') then
      begin
        cleanup_pkg.normalize_ids(l_text, false);
      exception when others then null;
      end;
    end if;

    begin
        cleanup_pkg.normalize_refs(l_text, p_template);
        exception when others then null;
    end;
    return l_text;
end;
