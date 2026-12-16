use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{c_void, CStr, CString};
use std::ptr;

use vst3::Steinberg::Vst::IAttributeList_::AttrID;
use vst3::Steinberg::Vst::{IAttributeList, IAttributeListTrait, IMessage, IMessageTrait, TChar};
use vst3::Steinberg::{int64, kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, uint32, FIDString, FUnknown, TUID};
use vst3::{Class, ComPtr, ComWrapper, Interface};

enum Value {
    Int(i64),
    Float(f64),
    Text(Vec<u16>),
    Bytes(Vec<u8>),
}

#[derive(Default)]
pub struct Attributes {
    values: RefCell<HashMap<Vec<u8>, Value>>,
}

impl Class for Attributes {
    type Interfaces = (IAttributeList,);
}

unsafe fn key(id: AttrID) -> Option<Vec<u8>> {
    (!id.is_null()).then(|| CStr::from_ptr(id).to_bytes().to_vec())
}

impl Attributes {
    unsafe fn put(&self, id: AttrID, value: Value) -> tresult {
        match key(id) {
            Some(k) => {
                self.values.borrow_mut().insert(k, value);
                kResultOk
            }
            None => kInvalidArgument,
        }
    }
}

impl IAttributeListTrait for Attributes {
    unsafe fn setInt(&self, id: AttrID, value: int64) -> tresult {
        self.put(id, Value::Int(value))
    }

    unsafe fn getInt(&self, id: AttrID, value: *mut int64) -> tresult {
        match (key(id).and_then(|k| match self.values.borrow().get(&k) { Some(Value::Int(v)) => Some(*v), _ => None }), value.is_null()) {
            (Some(v), false) => {
                *value = v;
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setFloat(&self, id: AttrID, value: f64) -> tresult {
        self.put(id, Value::Float(value))
    }

    unsafe fn getFloat(&self, id: AttrID, value: *mut f64) -> tresult {
        match (key(id).and_then(|k| match self.values.borrow().get(&k) { Some(Value::Float(v)) => Some(*v), _ => None }), value.is_null()) {
            (Some(v), false) => {
                *value = v;
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setString(&self, id: AttrID, string: *const TChar) -> tresult {
        if string.is_null() {
            return kInvalidArgument;
        }
        let mut text = Vec::new();
        let mut at = string;
        while *at != 0 && text.len() < 1 << 20 {
            text.push(*at as u16);
            at = at.add(1);
        }
        self.put(id, Value::Text(text))
    }

    unsafe fn getString(&self, id: AttrID, string: *mut TChar, size: uint32) -> tresult {
        let room = size as usize / 2;
        if string.is_null() || room == 0 {
            return kInvalidArgument;
        }
        let Some(k) = key(id) else { return kInvalidArgument };
        let values = self.values.borrow();
        let Some(Value::Text(text)) = values.get(&k) else { return kResultFalse };
        let n = text.len().min(room - 1);
        for (i, c) in text[..n].iter().enumerate() {
            *string.add(i) = *c as TChar;
        }
        *string.add(n) = 0;
        kResultOk
    }

    unsafe fn setBinary(&self, id: AttrID, data: *const c_void, size: uint32) -> tresult {
        if data.is_null() && size > 0 {
            return kInvalidArgument;
        }
        let bytes = if size == 0 { Vec::new() } else { std::slice::from_raw_parts(data as *const u8, size as usize).to_vec() };
        self.put(id, Value::Bytes(bytes))
    }

    unsafe fn getBinary(&self, id: AttrID, data: *mut *const c_void, size: *mut uint32) -> tresult {
        if data.is_null() || size.is_null() {
            return kInvalidArgument;
        }
        let Some(k) = key(id) else { return kInvalidArgument };
        let values = self.values.borrow();
        let Some(Value::Bytes(bytes)) = values.get(&k) else { return kResultFalse };
        *data = bytes.as_ptr() as *const c_void;
        *size = bytes.len() as uint32;
        kResultOk
    }
}

pub struct Message {
    id: RefCell<Option<CString>>,
    attributes: ComPtr<IAttributeList>,
}

impl Class for Message {
    type Interfaces = (IMessage,);
}

impl IMessageTrait for Message {
    unsafe fn getMessageID(&self) -> FIDString {
        self.id.borrow().as_ref().map_or(ptr::null(), |c| c.as_ptr())
    }

    unsafe fn setMessageID(&self, id: FIDString) {
        *self.id.borrow_mut() = (!id.is_null()).then(|| CStr::from_ptr(id).to_owned());
    }

    unsafe fn getAttributes(&self) -> *mut IAttributeList {
        self.attributes.as_ptr()
    }
}

fn same(a: *const TUID, iid: &[u8; 16]) -> bool {
    !a.is_null() && unsafe { std::slice::from_raw_parts(a as *const u8, 16) } == iid
}

/// IHostApplication::createInstance: the message and attribute list a plug-in's controller and processor send each
/// other through IConnectionPoint; anything else is not made here.
pub unsafe fn create(cid: *const TUID, iid: *const TUID, obj: *mut *mut c_void) -> tresult {
    if obj.is_null() {
        return kInvalidArgument;
    }
    *obj = ptr::null_mut();
    let made: Option<ComPtr<FUnknown>> = if same(cid, &IMessage::IID) {
        let Some(attributes) = ComWrapper::new(Attributes::default()).to_com_ptr::<IAttributeList>() else { return kResultFalse };
        ComWrapper::new(Message { id: RefCell::new(None), attributes }).to_com_ptr::<FUnknown>()
    } else if same(cid, &IAttributeList::IID) {
        ComWrapper::new(Attributes::default()).to_com_ptr::<FUnknown>()
    } else {
        return kNotImplemented;
    };
    match made {
        Some(unknown) => {
            let raw = unknown.as_ptr();
            ((*(*raw).vtbl).queryInterface)(raw, iid as *const TUID, obj)
        }
        None => kResultFalse,
    }
}
